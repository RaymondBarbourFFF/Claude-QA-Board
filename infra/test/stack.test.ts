/*
 * The synthesised stack (cdk.out from `npm test`'s synth, which needs the account's credentials for its lookups):
 * a private server as CloudFront's VPC origin, the WAF, the data volume's snapshots, no secret in the template, and the
 * office tunnel: its IAM user's narrow policy, the local server's distribution, and the nginx settings the server makes.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const name = process.env.QABOARD_CONFIG || 'fff';
const board = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', name + '.json'), 'utf8'));
const template = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'cdk.out', board.stackName + '.template.json'), 'utf8'));
const entries: [string, any][] = Object.entries(template.Resources);
const resources = entries.map(([, r]) => r);
const ofType = (type: string) => resources.filter((r) => r.Type === type);

test('CloudFront reaches the server as a VPC origin on 8080, with the origin key', () => {
  const dist = ofType('AWS::CloudFront::Distribution')[0].Properties.DistributionConfig;
  expect(dist.Aliases).toEqual([board.address]);
  expect(dist.Origins[0].VpcOriginConfig).toBeDefined();
  expect(dist.Origins[0].OriginCustomHeaders.map((h: any) => h.HeaderName)).toEqual(['X-Origin-Verify']);
  expect(ofType('AWS::CloudFront::VpcOrigin')[0].Properties.VpcOriginEndpointConfig).toMatchObject({ HTTPPort: 8080, OriginProtocolPolicy: 'http-only' });
});

test('the server has no public address, and only CloudFront\'s origin-facing addresses reach it, on 8080', () => {
  const server = ofType('AWS::EC2::Instance')[0].Properties;
  expect(server.NetworkInterfaces[0].AssociatePublicIpAddress).toBe(false);
  expect(server.KeyName).toBeUndefined();
  const ingress = ofType('AWS::EC2::SecurityGroupIngress').map((r) => r.Properties);
  expect(ingress).toEqual([expect.objectContaining({ SourcePrefixListId: board.originPrefixList, FromPort: 8080, ToPort: 8080 })]);
});

test('the data volume is kept and snapshotted daily for 14 days; the backups bucket is versioned and private', () => {
  const volume = entries.find(([, r]) => r.Type === 'AWS::EC2::Volume')![1];
  expect(volume.DeletionPolicy).toBe('Retain');
  expect(ofType('AWS::DLM::LifecyclePolicy')[0].Properties.PolicyDetails.Schedules[0].RetainRule).toEqual({ Count: 14 });
  const bucket = ofType('AWS::S3::Bucket')[0].Properties;
  expect(bucket.VersioningConfiguration).toEqual({ Status: 'Enabled' });
  expect(bucket.PublicAccessBlockConfiguration.BlockPublicAcls).toBe(true);
});

test('the WAF blocks by default, allows the configured IP sets, then a key, rate-limited', () => {
  const acl = ofType('AWS::WAFv2::WebACL')[0].Properties;
  expect(acl.DefaultAction.Block).toBeDefined();
  const sets = board.allowIpSetArns.length + (board.allowIpSetParameters || []).length;
  expect(acl.Rules.map((r: any) => r.Name)).toEqual([...Array.from({ length: sets }, (_, i) => 'allowed-' + i), 'key-rate', 'key']);
  const arns = acl.Rules.slice(0, sets).map((r: any) => r.Statement.IPSetReferenceStatement.Arn);
  expect(arns.slice(0, board.allowIpSetArns.length)).toEqual(board.allowIpSetArns);
  // Each parameter is read at deploy (a CloudFormation parameter of type AWS::SSM::Parameter::Value<String>).
  for (const [i, name] of (board.allowIpSetParameters || []).entries()) {
    const ref = arns[board.allowIpSetArns.length + i].Ref;
    expect(template.Parameters[ref]).toMatchObject({ Type: 'AWS::SSM::Parameter::Value<String>', Default: name });
  }
  expect(acl.Rules.find((r: any) => r.Name === 'key-rate').Statement.RateBasedStatement.Limit).toBe(2000);
});

test('no secret in the template: the keys are Secrets Manager\'s, and no IAM access key', () => {
  expect(ofType('AWS::IAM::AccessKey')).toEqual([]);
  const names = [board.secretPrefix + '/key', board.secretPrefix + '/origin-verify',
    ...(board.tunnelPublicKey !== undefined ? [board.secretPrefix + '/term-credential', board.secretPrefix + '/admin-key'] : []),
    ...(board.tunnelPublicKey !== undefined && board.localAddress ? [board.secretPrefix + '/local-login'] : [])];
  expect(ofType('AWS::SecretsManager::Secret').map((r) => r.Properties.Name).sort()).toEqual(names.sort());
});

const tunnel = board.tunnelPublicKey !== undefined;
const maybe = (on: boolean) => (on ? test : test.skip);
const ref = (r: any) => r && r.Ref;
const instanceId = entries.find(([, r]) => r.Type === 'AWS::EC2::Instance')![0];
const flat = (v: any): string => JSON.stringify(v);

maybe(tunnel)('the tunnel\'s IAM user may only start an SSH session on this server, and end or resume its own', () => {
  const user = entries.find(([, r]) => r.Type === 'AWS::IAM::User')!;
  expect(user[1].Properties.UserName).toBe(board.tunnelUserName || board.stackName + 'Tunnel');
  const policies = ofType('AWS::IAM::Policy').filter((p) => p.Properties.Users && p.Properties.Users.some((u: any) => ref(u) === user[0]));
  expect(policies).toHaveLength(1);
  const statements = policies[0].Properties.PolicyDocument.Statement;
  expect(statements).toHaveLength(2);
  const [start, own] = statements;
  expect(start.Effect).toBe('Allow');
  expect(start.Action).toBe('ssm:StartSession');
  expect(start.Condition).toEqual({ BoolIfExists: { 'ssm:SessionDocumentAccessCheck': 'true' } });
  expect(start.Resource).toHaveLength(2);
  expect(flat(start.Resource[0])).toContain(':instance/');
  expect(flat(start.Resource[0])).toContain(instanceId);
  expect(flat(start.Resource[1])).toMatch(/:ssm:.*::document\/AWS-StartSSHSession/);
  expect(flat(statements)).not.toContain('"*"');
  expect(own.Action.sort()).toEqual(['ssm:ResumeSession', 'ssm:TerminateSession']);
  expect(flat(own.Resource)).toContain(':session/${aws:username}-*');
  expect(ofType('AWS::IAM::AccessKey')).toEqual([]);
});

maybe(tunnel)('the tunnel\'s user data and configure document set the terminal and tunnel up, read the office key from its parameter', () => {
  const userData = flat(ofType('AWS::EC2::Instance')[0].Properties.UserData);
  for (const s of ['TERM_SECRET=' + board.secretPrefix + '/term-credential', 'ADMIN_SECRET=' + board.secretPrefix + '/admin-key',
    'TUNNEL_KEY_PARAM=' + board.secretPrefix + '/tunnel-public-key', 'LOCAL_PORT=13100', 'qaboard-tunnel begin']) {
    expect(userData).toContain(s);
  }
  expect(userData).not.toContain(board.tunnelPublicKey);   // a new key is a parameter change, never a stop and start
  const doc = ofType('AWS::SSM::Document')[0].Properties;
  expect(doc).toMatchObject({ Name: board.stackName + '-configure', DocumentType: 'Command', UpdateMethod: 'NewVersion' });
  const commands = flat(doc.Content.mainSteps[0].inputs.runCommand);
  expect(commands).toContain('qaboard-tunnel begin');
  expect(commands).not.toContain('mkfs');   // configure.sh alone: never the first boot's disk and code
  const param = ofType('AWS::SSM::Parameter').find((p) => p.Properties.Name === board.secretPrefix + '/tunnel-public-key');
  expect(param.Properties.Value).toBe(board.tunnelPublicKey);
});

maybe(!!board.localAddress)('the local server: its own distribution on the same VPC origin and WAF, nothing cached', () => {
  const dists = ofType('AWS::CloudFront::Distribution').map((d) => d.Properties.DistributionConfig);
  expect(dists).toHaveLength(2);
  const local = dists.find((d) => d.Aliases[0] === board.localAddress);
  const main = dists.find((d) => d.Aliases[0] === board.address);
  expect(ofType('AWS::CloudFront::VpcOrigin')).toHaveLength(1);
  expect(local.Origins[0].VpcOriginConfig).toEqual(main.Origins[0].VpcOriginConfig);
  expect(local.WebACLId).toEqual(main.WebACLId);
  expect(local.DefaultCacheBehavior.CachePolicyId).toBe('4135ea2d-6df8-44a3-9df3-4b5a84be39ad');   // CachingDisabled
  expect(local.DefaultCacheBehavior.OriginRequestPolicyId).toBe(main.DefaultCacheBehavior.OriginRequestPolicyId);
  const records = ofType('AWS::Route53::RecordSet').map((r) => r.Properties.Name);
  expect(records).toEqual(expect.arrayContaining([board.localAddress + '.']));
});

maybe(!!board.localAddress)('the WAF lets a key in for the board only, never the local server, which checks none', () => {
  const rule = ofType('AWS::WAFv2::WebACL')[0].Properties.Rules.find((r: any) => r.Name === 'key');
  const [hasKey, notLocal] = rule.Statement.AndStatement.Statements;
  expect(hasKey.OrStatement).toBeDefined();
  expect(notLocal.NotStatement.Statement.ByteMatchStatement).toMatchObject({
    FieldToMatch: { SingleHeader: { Name: 'host' } }, PositionalConstraint: 'STARTS_WITH', SearchString: board.localAddress
  });
});

// The nginx settings qaboard-config writes, made in a scratch folder with aws and systemctl stubbed.
function nginxSettings(localAddress: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaboard-config-'));
  const script = fs.readFileSync(path.join(__dirname, '..', 'server', 'configure.sh'), 'utf8');
  const config = /cat > \/usr\/local\/sbin\/qaboard-config <<'EOF'\n([\s\S]*?)\nEOF\n/.exec(script)![1];
  for (const d of ['etc/qaboard', 'etc/nginx/conf.d', 'bin']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  fs.writeFileSync(path.join(dir, 'etc/qaboard/settings'), ['REGION=us-east-1', 'BOARD_SECRET=b', 'ORIGIN_SECRET=o',
    'TERM_SECRET=t', 'ADMIN_SECRET=a', 'TUNNEL_KEY_PARAM=', 'LOCAL_PORT=13100', 'LOCAL_ADDRESS=' + localAddress].join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'bin/aws'), '#!/bin/bash\ncase "$*" in *secret-id\\ o*) echo ORIGINKEY;; *secret-id\\ b*) echo BOARDKEY;; *) echo OTHER;; esac\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'bin/systemctl'), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'qaboard-config'), config.split('/etc/').join(dir + '/etc/')
    .replace('/usr/local/sbin/qaboard-tunnel-key', 'true'), { mode: 0o755 });
  execFileSync('bash', [path.join(dir, 'qaboard-config')], { env: { PATH: dir + '/bin:/usr/bin:/bin' } });
  expect(fs.readFileSync(path.join(dir, 'etc/qaboard/env'), 'utf8')).toBe('QABOARD_KEY=BOARDKEY\nQABOARD_TERM_CREDENTIAL=OTHER\nQABOARD_ADMIN_KEY=OTHER\n');
  const conf = fs.readFileSync(path.join(dir, 'etc/nginx/conf.d/qaboard.conf'), 'utf8');
  fs.rmSync(dir, { recursive: true, force: true });
  return conf;
}

test('nginx: the board checks the origin key, gives the board key, and asks for the admin key before typing', () => {
  const conf = nginxSettings('');
  expect(conf).toContain('map $http_x_qa_key $qa_key { "" "BOARDKEY"; default $http_x_qa_key; }');
  expect(conf).toContain('if ($http_x_origin_verify != "ORIGINKEY") { return 403; }');
  expect(conf).toContain('map "$arg_admin$cookie_qaboard_term_rw" $term_rw_asked { "" 0; default 1; }');
  expect(conf).toMatch(/location \/terminal\/rw \{\s*if \(\$term_rw_asked = 0\) \{ return 403/);
  expect(conf.match(/server \{/g)).toHaveLength(1);   // no local server without its address
});

test('nginx: the local server, by its name, through the tunnel, with the origin key checked and never the board key', () => {
  const conf = nginxSettings('local.example.com');
  const local = conf.slice(conf.lastIndexOf('server {'));
  expect(local).toContain('server_name local.example.com;');
  expect(local).toMatch(/auth_basic_user_file \S*\/etc\/nginx\/qaboard-local\.htpasswd;/);   // its own browser login, always (QA board #222)
  expect(local).toContain('proxy_set_header Authorization "";');
  expect(conf.match(/server \{/g)).toHaveLength(2);
  expect(local).toContain('if ($http_x_origin_verify != "ORIGINKEY") { return 403; }');
  expect(local).toContain('proxy_pass http://127.0.0.1:13100;');
  expect(local).toContain('proxy_set_header X-QA-Key "";');
  expect(local).not.toContain('BOARDKEY');
  expect(local).not.toContain('$qa_key');
  expect(local).toContain('proxy_set_header X-Forwarded-For $viewer_ip;');
  expect(local).toMatch(/include \S*\/etc\/nginx\/qaboard-proxy\.conf;/);   // websockets, Host, https, long timeouts
  expect(local).toContain('error_page 502 504 = @down;');
});

test('nginx: the local server\'s login once given is a cookie, so Chrome dropping the Basic login never asks again', () => {
  const conf = nginxSettings('local.example.com');
  const local = conf.slice(conf.lastIndexOf('server {'));
  const map = /map \$cookie_fff_local \$local_login \{ "([0-9a-f]{32})" off; default "FFF local server"; \}/.exec(conf);
  expect(map).not.toBeNull();
  expect(local).toContain('auth_basic $local_login;');
  // Given only with an answer the login let through: never "always", which would put it on nginx's own 401 too.
  expect(local).toContain('add_header Set-Cookie "fff_local=' + map![1] + '; Max-Age=2592000; Path=/; Secure; HttpOnly; SameSite=Lax";');
  expect(local).not.toMatch(/Set-Cookie[^;\n]*;[^\n]*always;/);
  expect(nginxSettings('local.example.com')).not.toContain(map![1]);   // no login to make it from: a new random one each time
});

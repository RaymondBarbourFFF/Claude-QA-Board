/*
 * The synthesised stack (cdk.out from `npm test`'s synth, which needs the account's credentials for its lookups):
 * a private server as CloudFront's VPC origin, the WAF, the data volume's snapshots, and no secret in the template.
 */
import * as fs from 'fs';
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
  expect(acl.Rules.map((r: any) => r.Name)).toEqual([...board.allowIpSetArns.map((_: string, i: number) => 'allowed-' + i), 'key-rate', 'key']);
  expect(acl.Rules.slice(0, board.allowIpSetArns.length).map((r: any) => r.Statement.IPSetReferenceStatement.Arn)).toEqual(board.allowIpSetArns);
  expect(acl.Rules.find((r: any) => r.Name === 'key-rate').Statement.RateBasedStatement.Limit).toBe(2000);
});

test('no secret in the template: the keys are Secrets Manager\'s, and no IAM access key', () => {
  expect(ofType('AWS::IAM::AccessKey')).toEqual([]);
  expect(ofType('AWS::SecretsManager::Secret').map((r) => r.Properties.Name).sort())
    .toEqual([board.secretPrefix + '/key', board.secretPrefix + '/origin-verify']);
});

/*
 * QaBoardStack: the QA board on a server of its own in AWS, behind CloudFront (infra/README.md). Deployed on its own
 * with `npx cdk deploy -c config=<name>` into an account that already has a VPC with private subnets (and a way out to
 * the internet) and a Route 53 hosted zone for the board's address; it changes nothing of theirs.
 *   - The server: a small ARM instance (Amazon Linux 2023, config ami) in one of the VPC's private subnets, with no
 *     public address and no SSH (reached by Systems Manager alone). Its user data, server/setup.sh, runs this
 *     repository's server/qaboard.py at config ref as a systemd service on 127.0.0.1:8787, behind nginx on 8080, and
 *     installs security updates daily. The user data runs once: a later change reaches the server through
 *     qaboard-update, never by replacing it.
 *   - Its data (qaboard.db and docs/) is on an EBS volume of its own, kept if the server is replaced or the stack is
 *     removed: a daily snapshot kept 14 days (Data Lifecycle Manager), and the server's nightly copy of the database
 *     (a consistent sqlite backup) and docs/ to a private, versioned bucket.
 *   - CloudFront reaches it as a VPC origin, straight to the server's 8080 (its security group lets in only CloudFront's
 *     origin-facing addresses, config originPrefixList), sending X-Origin-Verify with the key in Secrets Manager
 *     (<secretPrefix>/origin-verify): nginx refuses a request without it.
 *   - The WAF: the addresses in the IP sets config allowIpSetArns names, and those whose ARNs are in the parameters
 *     allowIpSetParameters names (read at deploy; FFF's admins' tester-page addresses, kept by its site's app; read,
 *     never changed: an office's), whose
 *     browsers nginx gives the board's key; and, from anywhere, a request carrying a key (the X-QA-Key header or
 *     ?key=), which the board itself checks: Claude sessions and the board's watcher on changing addresses. Those are
 *     limited to 2000 requests in 5 minutes from one address. Everyone else gets server/blocked.html.
 *   - The board's key is <secretPrefix>/key in Secrets Manager (made here with a placeholder; its value put in once with
 *     put-secret-value, never in a file), read by the server at each start of the board.
 *   - The office tunnel (config tunnelPublicKey; README "The office tunnel"): the office machine logs in as the server's
 *     user tunnel through Systems Manager (AWS-StartSSHSession, so no port is opened) as the IAM user config
 *     tunnelUserName, which may start such a session on this server alone, and brings the office's two ttyd's (the
 *     board's web terminal: --term-* and --admin-key, the secrets <secretPrefix>/term-credential and /admin-key) and the
 *     FFF local server to the server's 127.0.0.1. The local server is a second distribution at config localAddress, with
 *     the same VPC origin, WAF and nginx (its own server block there), cached never; the WAF lets a key in for the
 *     board's address only, as nothing but the board checks it.
 *   - Server changes after its first boot (user data runs once): the Systems Manager document <stackName>-configure runs
 *     server/configure.sh, with this stack's settings, on the running server.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as dlm from 'aws-cdk-lib/aws-dlm';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as route53Targets from 'aws-cdk-lib/aws-route53-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import { Construct } from 'constructs';

/** A board's settings: config/<name>.json (config/example.json says what each is). */
export interface BoardConfig {
  stackName: string;
  account: string;
  region: string;
  address: string;
  zoneName: string;
  vpcId: string;
  allowIpSetArns: string[];
  /** Parameter Store names holding more IP sets' ARNs to allow (one kept by another app, as FFF's admins'). */
  allowIpSetParameters?: string[];
  originPrefixList: string;
  ami: string;
  ref: string;
  instanceType: string;
  dataGb: number;
  secretPrefix: string;
  boardName: string;
  accent: string;
  maxDocMb: number;
  /** The office tunnel: the office machine's ssh-ed25519 public key (a value starting "PLACEHOLDER" until it is known). */
  tunnelPublicKey?: string;
  /** The IAM user the office machine starts the tunnel's session as (default <stackName>Tunnel). */
  tunnelUserName?: string;
  /** The FFF local server's address through the tunnel (in zoneName), or none. */
  localAddress?: string;
}

export interface QaBoardStackProps extends cdk.StackProps {
  board: BoardConfig;
}

// The board's repository: public, so the server clones it with no key.
const BOARD_REPO = 'https://github.com/RaymondBarbourFFF/Claude-QA-Board.git';   // FFF's own fork (question 222)
// The tag Data Lifecycle Manager snapshots by.
const SNAPSHOT_TAG = { key: 'qaboard-snapshots', value: 'daily' };
// The office tunnel's ports on the server's 127.0.0.1: the web terminal's two ttyd's (typing, watching) and the local
// server. The tunnel login may listen on these alone (server/configure.sh).
export const TUNNEL_PORTS = { termRw: 7781, termRo: 7782, local: 13100 };
const ED25519_KEY = /^ssh-ed25519 [A-Za-z0-9+/]+={0,3}( [A-Za-z0-9@._-]+)?$/;

/** The tunnel's public key as config gives it: one ssh-ed25519 key, or a placeholder (no one can log in). */
function tunnelKey(value: string): string {
  if (ED25519_KEY.test(value) || /^PLACEHOLDER[^\n\r]*$/.test(value)) return value;
  throw new Error('config tunnelPublicKey: one ssh-ed25519 public key on one line (no options), or a placeholder');
}

export class QaBoardStack extends cdk.Stack {
  readonly distribution: cloudfront.Distribution;
  readonly instance: ec2.Instance;

  constructor(scope: Construct, id: string, props: QaBoardStackProps) {
    super(scope, id, props);
    const { board } = props;
    const stack = this;
    const address = board.address;
    const name = board.stackName.toLowerCase();
    const vpc = ec2.Vpc.fromLookup(this, 'Vpc', { vpcId: board.vpcId });
    const zone = route53.HostedZone.fromLookup(this, 'Zone', { domainName: board.zoneName });
    const originKeyName = board.secretPrefix + '/origin-verify';
    const boardKeyName = board.secretPrefix + '/key';
    const originKey = new secretsmanager.Secret(this, 'OriginKey', {
      secretName: originKeyName,
      description: 'The key CloudFront sends the QA board in X-Origin-Verify (nginx refuses a request without it)',
      generateSecretString: { passwordLength: 40, excludePunctuation: true }
    });
    const boardKey = new secretsmanager.Secret(this, 'BoardKey', {
      secretName: boardKeyName,
      description: 'The QA board\'s own key (put in with put-secret-value; the server reads it at each start of the board)',
      generateSecretString: { passwordLength: 32, excludePunctuation: true }
    });
    // The office tunnel's: the ttyd's user:password, and the key typing in the web terminal needs (both made with
    // placeholders, their values put in with put-secret-value), and the office's public key, not secret.
    const tunnel = board.tunnelPublicKey !== undefined;
    if (board.localAddress !== undefined && !tunnel) throw new Error('config localAddress needs the tunnel (tunnelPublicKey)');
    if (board.localAddress !== undefined && !(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(board.localAddress)
        && board.localAddress.endsWith('.' + board.zoneName) && board.localAddress !== address)) {
      throw new Error('config localAddress: a name in zoneName, not the board\'s address');
    }
    const termCredentialName = board.secretPrefix + '/term-credential';
    const adminKeyName = board.secretPrefix + '/admin-key';
    const tunnelKeyName = board.secretPrefix + '/tunnel-public-key';
    const termCredential = tunnel ? new secretsmanager.Secret(this, 'TermCredential', {
      secretName: termCredentialName,
      description: 'user:password of the office\'s ttyd\'s (ttyd -c), which the QA board sends them through the tunnel (put in with put-secret-value)',
      generateSecretString: { passwordLength: 32, excludePunctuation: true }
    }) : undefined;
    const adminKey = tunnel ? new secretsmanager.Secret(this, 'AdminKey', {
      secretName: adminKeyName,
      description: 'The QA board\'s admin key: typing in its web terminal (put in with put-secret-value)',
      generateSecretString: { passwordLength: 32, excludePunctuation: true }
    }) : undefined;
    // The local server's own browser login (QA board #222: Raymond's choice), in front of its admin's password alone:
    // the user is fixed, the password made by Secrets Manager and read from there by the team.
    const localLoginName = board.secretPrefix + '/local-login';
    const localLogin = tunnel && board.localAddress ? new secretsmanager.Secret(this, 'LocalLogin', {
      secretName: localLoginName,
      description: 'The browser login (user and password) nginx asks for in front of the FFF local server at its own address',
      generateSecretString: { secretStringTemplate: JSON.stringify({ user: 'fff' }), generateStringKey: 'password', passwordLength: 24, excludePunctuation: true }
    }) : undefined;
    const tunnelKeyParam = tunnel ? new ssm.StringParameter(this, 'TunnelPublicKey', {
      parameterName: tunnelKeyName, stringValue: tunnelKey(board.tunnelPublicKey!),
      description: 'The office machine\'s public key for the QA board\'s tunnel login (read at each start of the board)'
    }) : undefined;
    const backups = new s3.Bucket(this, 'Backups', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      lifecycleRules: [{ noncurrentVersionExpiration: cdk.Duration.days(30) }],
      removalPolicy: cdk.RemovalPolicy.RETAIN
    });

    // The server, in the first private subnet, and its data volume in the same zone.
    const subnet = vpc.selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }).subnets[0];
    const securityGroup = new ec2.SecurityGroup(this, 'SecurityGroup', {
      vpc, description: 'The QA board - 8080 from the CloudFront VPC origin only', allowAllOutbound: true
    });
    securityGroup.addIngressRule(ec2.Peer.prefixList(board.originPrefixList), ec2.Port.tcp(8080), 'CloudFront origin-facing');
    const role = new iam.Role(this, 'Role', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')]
    });
    originKey.grantRead(role);
    boardKey.grantRead(role);
    termCredential?.grantRead(role);
    adminKey?.grantRead(role);
    localLogin?.grantRead(role);
    tunnelKeyParam?.grantRead(role);
    backups.grantReadWrite(role);
    const volume = new ec2.Volume(this, 'Data', {
      availabilityZone: subnet.availabilityZone,
      size: cdk.Size.gibibytes(board.dataGb),
      volumeType: ec2.EbsDeviceVolumeType.GP3,
      encrypted: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN
    });
    cdk.Tags.of(volume).add(SNAPSHOT_TAG.key, SNAPSHOT_TAG.value);
    cdk.Tags.of(volume).add('Name', name + '-data');

    // The settings server/setup.sh and server/configure.sh are run with: at the first boot (user data), and by the
    // configure document on the running server.
    const settings = [
      'REGION=' + stack.region,
      'BUCKET=' + backups.bucketName,
      'ORIGIN_SECRET=' + originKeyName,
      'BOARD_SECRET=' + boardKeyName,
      "BOARD_NAME='" + board.boardName.replace(/'/g, '') + "'",
      'BOARD_ACCENT=' + board.accent.replace(/[^#0-9a-fA-F]/g, ''),
      'MAX_DOC_MB=' + Math.round(board.maxDocMb),
      ...(tunnel ? [
        'TERM_SECRET=' + termCredentialName,
        'ADMIN_SECRET=' + adminKeyName,
        'TUNNEL_KEY_PARAM=' + tunnelKeyName,
        'TERM_RW_PORT=' + TUNNEL_PORTS.termRw,
        'TERM_RO_PORT=' + TUNNEL_PORTS.termRo,
        'LOCAL_PORT=' + TUNNEL_PORTS.local,
        'LOCAL_ADDRESS=' + (board.localAddress || ''),
        'LOCAL_LOGIN_SECRET=' + (localLogin ? localLoginName : '')
      ] : [])
    ];
    const serverFile = (file: string) => fs.readFileSync(path.join(__dirname, '..', 'server', file), 'utf8');
    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      ...settings,
      'VOLUME_ID=' + volume.volumeId,
      'BOARD_REPO=' + BOARD_REPO,
      'BOARD_REF=' + board.ref,
      serverFile('setup.sh'),
      serverFile('configure.sh'));
    this.instance = new ec2.Instance(this, 'Server', {
      vpc,
      vpcSubnets: { subnets: [subnet] },
      instanceType: new ec2.InstanceType(board.instanceType),
      machineImage: ec2.MachineImage.genericLinux({ [stack.region]: board.ami }),
      securityGroup,
      role,
      userData,
      associatePublicIpAddress: false,
      requireImdsv2: true,
      ssmSessionPermissions: true,
      blockDevices: [{ deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(10, { volumeType: ec2.EbsDeviceVolumeType.GP3, encrypted: true }) }]
    });
    cdk.Tags.of(this.instance).add('Name', name);
    new ec2.CfnVolumeAttachment(this, 'DataAttachment', {
      instanceId: this.instance.instanceId, volumeId: volume.volumeId, device: '/dev/sdf'
    });
    // server/configure.sh with these settings, for the running server (aws ssm send-command, README "Running it").
    const configure = new ssm.CfnDocument(this, 'Configure', {
      name: board.stackName + '-configure',
      documentType: 'Command',
      updateMethod: 'NewVersion',
      content: {
        schemaVersion: '2.2',
        description: 'The QA board: server/configure.sh with the stack\'s settings (restarts the board)',
        mainSteps: [{ action: 'aws:runShellScript', name: 'configure', inputs: {
          timeoutSeconds: '600', runCommand: ['#!/bin/bash', ...settings, ...serverFile('configure.sh').split('\n')]
        } }]
      }
    });

    // The office tunnel's IAM user: a Systems Manager session to this server's sshd (AWS-StartSSHSession) and nothing
    // else, not even a shell session (SessionDocumentAccessCheck: only the documents named here); its own sessions
    // ended or resumed. Its access key is made by hand, never here (README "The office tunnel").
    const tunnelUser = tunnel ? new iam.User(this, 'TunnelUser', { userName: board.tunnelUserName || board.stackName + 'Tunnel' }) : undefined;
    if (tunnelUser) {
      tunnelUser.addToPolicy(new iam.PolicyStatement({
        sid: 'TunnelSession',
        actions: ['ssm:StartSession'],
        resources: [
          stack.formatArn({ service: 'ec2', resource: 'instance', resourceName: this.instance.instanceId }),
          stack.formatArn({ service: 'ssm', account: '', resource: 'document', resourceName: 'AWS-StartSSHSession' })
        ],
        conditions: { BoolIfExists: { 'ssm:SessionDocumentAccessCheck': 'true' } }
      }));
      tunnelUser.addToPolicy(new iam.PolicyStatement({
        sid: 'OwnSessions',
        actions: ['ssm:TerminateSession', 'ssm:ResumeSession'],
        resources: [stack.formatArn({ service: 'ssm', resource: 'session', resourceName: '${aws:username}-*' })]
      }));
    }
    // A failed host: the server is moved to another, its volumes with it.
    new cloudwatch.Alarm(this, 'Recover', {
      alarmDescription: 'The QA board\'s host failed its status check: recover the server',
      metric: new cloudwatch.Metric({
        namespace: 'AWS/EC2', metricName: 'StatusCheckFailed_System',
        dimensionsMap: { InstanceId: this.instance.instanceId }, statistic: 'Maximum', period: cdk.Duration.minutes(1)
      }),
      threshold: 1, evaluationPeriods: 2, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD
    }).addAlarmAction({ bind: () => ({ alarmActionArn: 'arn:aws:automate:' + stack.region + ':ec2:recover' }) });

    // The data volume's daily snapshots, kept 14 days.
    const dlmRole = new iam.Role(this, 'SnapshotsRole', {
      assumedBy: new iam.ServicePrincipal('dlm.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSDataLifecycleManagerServiceRole')]
    });
    new dlm.CfnLifecyclePolicy(this, 'Snapshots', {
      description: 'QA board data daily kept 14 days',
      state: 'ENABLED',
      executionRoleArn: dlmRole.roleArn,
      policyDetails: {
        resourceTypes: ['VOLUME'],
        targetTags: [{ key: SNAPSHOT_TAG.key, value: SNAPSHOT_TAG.value }],
        schedules: [{
          name: 'daily', copyTags: true,
          createRule: { interval: 24, intervalUnit: 'HOURS', times: ['23:00'] },
          retainRule: { count: 14 }
        }]
      }
    });

    const certificate = new acm.Certificate(this, 'Certificate', {
      domainName: address,
      validation: acm.CertificateValidation.fromDns(zone)
    });
    const visibility = (metricName: string) => ({ cloudWatchMetricsEnabled: true, metricName, sampledRequestsEnabled: true });
    const hasKey: wafv2.CfnWebACL.StatementProperty = {
      orStatement: { statements: [
        { sizeConstraintStatement: { fieldToMatch: { singleHeader: { Name: 'x-qa-key' } }, comparisonOperator: 'GT', size: 0,
          textTransformations: [{ priority: 0, type: 'NONE' }] } },
        { sizeConstraintStatement: { fieldToMatch: { singleQueryArgument: { Name: 'key' } }, comparisonOperator: 'GT', size: 0,
          textTransformations: [{ priority: 0, type: 'NONE' }] } }
      ] }
    };
    const allowed = [...board.allowIpSetArns,
      ...(board.allowIpSetParameters || []).map((name) => ssm.StringParameter.valueForStringParameter(this, name))];
    const acl = new wafv2.CfnWebACL(this, 'WebAcl', {
      scope: 'CLOUDFRONT',
      defaultAction: { block: { customResponse: { responseCode: 403, customResponseBodyKey: 'blocked' } } },
      customResponseBodies: { blocked: { contentType: 'TEXT_HTML',
        content: fs.readFileSync(path.join(__dirname, '..', 'server', 'blocked.html'), 'utf8') } },
      description: 'The QA board - its allowed addresses, and requests carrying the board key',
      visibilityConfig: visibility(name),
      rules: [
        ...allowed.map((arn, i) => ({ name: 'allowed-' + i, priority: i, action: { allow: {} },
          statement: { ipSetReferenceStatement: { arn } }, visibilityConfig: visibility(name + '-allowed-' + i) })),
        { name: 'key-rate', priority: 100, action: { block: {} },
          statement: { rateBasedStatement: { limit: 2000, evaluationWindowSec: 300, aggregateKeyType: 'IP', scopeDownStatement: hasKey } },
          visibilityConfig: visibility(name + '-key-rate') },
        // Only the board checks a key: none lets anyone into the local server.
        { name: 'key', priority: 101, action: { allow: {} }, visibilityConfig: visibility(name + '-key'),
          statement: board.localAddress ? { andStatement: { statements: [hasKey, { notStatement: { statement: {
            byteMatchStatement: { fieldToMatch: { singleHeader: { Name: 'host' } }, positionalConstraint: 'STARTS_WITH',
              searchString: board.localAddress, textTransformations: [{ priority: 0, type: 'LOWERCASE' }] } } } }] } } : hasKey }
      ]
    });

    const noindex = new cloudfront.ResponseHeadersPolicy(this, 'NoIndex', {
      responseHeadersPolicyName: name + '-noindex',
      customHeadersBehavior: { customHeaders: [{ header: 'X-Robots-Tag', value: 'noindex, nofollow', override: true }] }
    });
    const origin = origins.VpcOrigin.withEc2Instance(this.instance, {
      vpcOriginName: name,
      httpPort: 8080,
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
      readTimeout: cdk.Duration.seconds(60),
      keepaliveTimeout: cdk.Duration.seconds(60),
      customHeaders: { 'X-Origin-Verify': originKey.secretValue.unsafeUnwrap() }
    });
    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: 'The QA board, ' + address,
      domainNames: [address],
      certificate,
      enableIpv6: false,
      webAclId: acl.attrArn,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      defaultBehavior: {
        origin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        // The viewer's Host too: the board writes its own address into the links it gives.
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER,
        responseHeadersPolicy: noindex,
        compress: true
      }
    });
    new route53.ARecord(this, 'Address', {
      zone, recordName: address,
      target: route53.RecordTarget.fromAlias(new route53Targets.CloudFrontTarget(this.distribution))
    });

    // The FFF local server through the tunnel: its own certificate and distribution, the same VPC origin (nginx tells
    // the two apart by the Host), WAF and headers, nothing cached. IPv4 only, as the board's: the WAF's IP sets are.
    if (board.localAddress) {
      const localCertificate = new acm.Certificate(this, 'LocalCertificate', {
        domainName: board.localAddress,
        validation: acm.CertificateValidation.fromDns(zone)
      });
      const local = new cloudfront.Distribution(this, 'LocalDistribution', {
        comment: 'The FFF local server through the QA board\'s tunnel, ' + board.localAddress,
        domainNames: [board.localAddress],
        certificate: localCertificate,
        enableIpv6: false,
        webAclId: acl.attrArn,
        priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
        defaultBehavior: {
          origin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER,
          responseHeadersPolicy: noindex,
          compress: true
        }
      });
      new route53.ARecord(this, 'LocalAddress', {
        zone, recordName: board.localAddress,
        target: route53.RecordTarget.fromAlias(new route53Targets.CloudFrontTarget(local))
      });
      new cdk.CfnOutput(this, 'QaBoardLocalLogin', { value: localLoginName, description: 'The local address\'s browser login: aws secretsmanager get-secret-value --secret-id it' });
      new cdk.CfnOutput(this, 'QaBoardLocal', { value: 'https://' + board.localAddress + '/', description: 'The FFF local server through the tunnel' });
    }

    // The settings it was deployed with, kept beside it (config/<name>.json is git-ignored): fetch them to deploy again.
    new ssm.StringParameter(this, 'DeployConfig', {
      parameterName: board.secretPrefix + '/deploy-config', stringValue: JSON.stringify(board, null, 1),
      description: 'config/<name>.json this board was deployed with (not secret)'
    });
    new cdk.CfnOutput(this, 'QaBoardServer', { value: this.instance.instanceId, description: 'aws ssm start-session --target it' });
    new cdk.CfnOutput(this, 'QaBoardBackups', { value: backups.bucketName, description: 'The nightly copies (nightly/qaboard.db, nightly/docs.tar.gz)' });
    new cdk.CfnOutput(this, 'QaBoardKey', { value: boardKeyName, description: 'The board\'s key: put-secret-value once, then restart qaboard' });
    new cdk.CfnOutput(this, 'QaBoardConfigure', { value: configure.ref, description: 'aws ssm send-command --document-name it: server/configure.sh on the running server' });
    if (tunnelUser) {
      new cdk.CfnOutput(this, 'QaBoardTunnelUser', { value: tunnelUser.userName, description: 'The office tunnel\'s IAM user (its access key made by hand)' });
    }
  }
}

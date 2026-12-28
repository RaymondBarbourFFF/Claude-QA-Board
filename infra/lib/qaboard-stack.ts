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
}

export interface QaBoardStackProps extends cdk.StackProps {
  board: BoardConfig;
}

// The board's repository: public, so the server clones it with no key.
const BOARD_REPO = 'https://github.com/RaymondBarbourFFF/Claude-QA-Board.git';   // FFF's own fork (question 222)
// The tag Data Lifecycle Manager snapshots by.
const SNAPSHOT_TAG = { key: 'qaboard-snapshots', value: 'daily' };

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

    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      'REGION=' + stack.region,
      'VOLUME_ID=' + volume.volumeId,
      'BUCKET=' + backups.bucketName,
      'ORIGIN_SECRET=' + originKeyName,
      'BOARD_SECRET=' + boardKeyName,
      'BOARD_REPO=' + BOARD_REPO,
      'BOARD_REF=' + board.ref,
      "BOARD_NAME='" + board.boardName.replace(/'/g, '') + "'",
      'BOARD_ACCENT=' + board.accent.replace(/[^#0-9a-fA-F]/g, ''),
      'MAX_DOC_MB=' + Math.round(board.maxDocMb),
      fs.readFileSync(path.join(__dirname, '..', 'server', 'setup.sh'), 'utf8'));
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
        { name: 'key', priority: 101, action: { allow: {} }, statement: hasKey, visibilityConfig: visibility(name + '-key') }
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

    // The settings it was deployed with, kept beside it (config/<name>.json is git-ignored): fetch them to deploy again.
    new ssm.StringParameter(this, 'DeployConfig', {
      parameterName: board.secretPrefix + '/deploy-config', stringValue: JSON.stringify(board, null, 1),
      description: 'config/<name>.json this board was deployed with (not secret)'
    });
    new cdk.CfnOutput(this, 'QaBoardServer', { value: this.instance.instanceId, description: 'aws ssm start-session --target it' });
    new cdk.CfnOutput(this, 'QaBoardBackups', { value: backups.bucketName, description: 'The nightly copies (nightly/qaboard.db, nightly/docs.tar.gz)' });
    new cdk.CfnOutput(this, 'QaBoardKey', { value: boardKeyName, description: 'The board\'s key: put-secret-value once, then restart qaboard' });
  }
}

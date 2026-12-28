/*
 * The QA board's CDK app (infra/README.md): one stack per board, its settings config/<name>.json, chosen by
 * `-c config=<name>` (fff when left out).
 */
import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { BoardConfig, QaBoardStack } from '../lib/qaboard-stack';

const app = new cdk.App();
const name = app.node.tryGetContext('config') || 'fff';
const board: BoardConfig = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', name + '.json'), 'utf8'));
new QaBoardStack(app, board.stackName, {
  board,
  env: { account: board.account, region: board.region },
  description: 'The QA board at ' + board.address + ' (github.com/XRayA4T/Claude-QA-Board, infra/)'
});

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const workflowPath = path.resolve(here, '../n8n/WHATSAPP_AI_AUTOMATION_SYSTEM_RAILWAY.json');

if (!fs.existsSync(workflowPath)) {
  console.log('n8n workflow export is maintained in n8n Cloud; skipping optional export validation in the Railway Gateway repository.');
  process.exit(0);
}

const workflow = JSON.parse(fs.readFileSync(workflowPath, 'utf8'));
const names = new Set(workflow.nodes.map(node => node.name));
const errors = [];

if (workflow.active !== false) errors.push('Workflow must remain inactive on import.');
if (!workflow.nodes.some(node => node.name === 'WhatsApp Event Webhook')) errors.push('Webhook trigger missing.');
if (!workflow.nodes.some(node => node.name === 'Google Gemini Chat Model')) errors.push('Gemini model node missing.');
if (!workflow.nodes.some(node => node.name === 'Upsert Incoming Message in MongoDB')) errors.push('Incoming message persistence missing.');

for (const [source, connection] of Object.entries(workflow.connections || {})) {
  if (!names.has(source)) errors.push(`Unknown connection source: ${source}`);
  for (const output of connection.main || []) {
    for (const edge of output) {
      if (!names.has(edge.node)) errors.push(`Unknown connection target: ${source} -> ${edge.node}`);
    }
  }
}

for (const node of workflow.nodes) {
  const code = node.parameters?.jsCode;
  if (!code) continue;
  try {
    new Function(`return (async function n8nCodeNode(){\n${code}\n})`);
  } catch (error) {
    errors.push(`Code syntax error in ${node.name}: ${error.message}`);
  }
}

if (errors.length) {
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log(`Workflow OK: ${workflow.nodes.length} nodes; all connections resolve; Code node bodies parse.`);

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { OpenAIResponsesModelPort } from './openaiResponsesModelPort.js';

test('OpenAI model port executes one bounded tool then requests a strict brief', async () => {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.setHeader('Content-Type', 'application/json');
    if (requests.length === 1) {
      res.end(JSON.stringify({
        id: 'resp_tool',
        model: 'gpt-test',
        output: [{
          type: 'function_call',
          call_id: 'call_context',
          name: 'inspect_mission_inputs',
          arguments: '{}',
        }],
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      }));
      return;
    }
    res.end(JSON.stringify({
      id: 'resp_brief',
      model: 'gpt-test',
      output: [{
        type: 'message',
        content: [{
          type: 'output_text',
          text: JSON.stringify({
            summary: 'Austin context inspected.',
            observations: [{ statement: 'Latitude is 30.2672.', classification: 'observed' }],
            proposed_actions: [],
            knowledge_references: [],
            research_request: {
              needed: true,
              query: 'Austin current events',
              rationale: 'Fresh reporting is needed.',
              timespan: '48h',
              max_sources: 6,
            },
            approval_prompt: 'Approve this exact brief?',
          }),
        }],
      }],
      usage: { input_tokens: 20, output_tokens: 8, total_tokens: 28 },
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const modelPort = new OpenAIResponsesModelPort({
      apiKey: 'test-key-not-real',
      model: 'gpt-test',
      endpoint: `http://127.0.0.1:${port}/v1/responses`,
    });
    let executed = 0;
    const result = await modelPort.runPrimaryAgent({
      mission: {
        mission_id: 'mission_20260825220000_abcdef123456',
        objective: 'Inspect Austin.',
        operator_directive: 'Do not publish.',
        requested_outputs: ['context_snapshot'],
        forbidden_actions: ['publish', 'external_action'],
        approval_points: ['approve_analysis'],
      },
      tools: [{
        type: 'function',
        name: 'inspect_mission_inputs',
        description: 'Read context.',
        parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
        strict: true,
      }],
      executeTool: async (name, args, callId) => {
        executed += 1;
        assert.equal(name, 'inspect_mission_inputs');
        assert.deepEqual(args, {});
        assert.equal(callId, 'call_context');
        return { context: { view: { camera: { latitude: 30.2672 } } } };
      },
    });
    assert.equal(executed, 1);
    assert.equal(result.output.summary, 'Austin context inspected.');
    assert.equal(result.usage.total_tokens, 42);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].store, false);
    assert.equal(requests[0].tool_choice, 'required');
    assert.deepEqual(requests[0].include, ['reasoning.encrypted_content']);
    assert.equal(requests[1].tool_choice, 'none');
    assert.equal(requests[1].text.format.type, 'json_schema');
    assert.ok(requests[1].text.format.schema.properties.research_request);
    assert.equal(requests[1].input.at(-1).type, 'function_call_output');
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});

test('OpenAI model port runs the source-backed pass through one separate inspection tool', async () => {
  const requests = [];
  const outputs = [
    {
      id: 'resp_research_tool',
      model: 'gpt-test',
      output: [{
        type: 'function_call',
        call_id: 'call_research',
        name: 'inspect_research_inputs',
        arguments: '{}',
      }],
      usage: { input_tokens: 8, output_tokens: 2, total_tokens: 10 },
    },
    {
      id: 'resp_research_brief',
      model: 'gpt-test',
      output: [{
        type: 'message',
        content: [{
          type: 'output_text',
          text: JSON.stringify({
            summary: 'Indexed reporting reviewed.',
            findings: [{
              statement: 'One headline was indexed.',
              classification: 'source_reported',
              source_references: ['source_abcdef1234567890abcdef12'],
            }],
            proposed_actions: [],
            knowledge_references: [],
            source_references: ['source_abcdef1234567890abcdef12'],
            limitations: ['Headline metadata only.'],
            approval_prompt: 'Approve the source-backed brief?',
          }),
        }],
      }],
      usage: { input_tokens: 12, output_tokens: 6, total_tokens: 18 },
    },
  ];
  const modelPort = new OpenAIResponsesModelPort({
    apiKey: 'test-key-not-real',
    model: 'gpt-test',
    fetchImpl: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return new Response(JSON.stringify(outputs.shift()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  const result = await modelPort.runSourceBackedAgent({
    mission: {
      mission_id: 'mission_20260825220000_abcdef123456',
      objective: 'Inspect Austin reporting.',
      operator_directive: 'Do not publish.',
      forbidden_actions: ['publish', 'external_action'],
      approval_points: ['approve_analysis'],
    },
    research: {
      research_run_id: 'research_20260825221000_abcdef123456',
      sha256: 'a'.repeat(64),
    },
    tools: [{
      type: 'function',
      name: 'inspect_research_inputs',
      description: 'Read approved research.',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      strict: true,
    }],
    executeTool: async (name, args) => {
      assert.equal(name, 'inspect_research_inputs');
      assert.deepEqual(args, {});
      return { approved_research: { sources: [{ source_id: 'source_abcdef1234567890abcdef12' }] } };
    },
  });
  assert.equal(result.output.findings[0].classification, 'source_reported');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].tool_choice, 'required');
  assert.equal(requests[1].tool_choice, 'none');
  assert.equal(requests[1].text.format.name, 'jarvis_source_backed_brief');
  assert.ok(requests[1].text.format.schema.properties.source_references);
});

test('OpenAI model port reports missing credentials before any request', () => {
  const port = new OpenAIResponsesModelPort({ apiKey: '', model: 'gpt-test' });
  assert.deepEqual(port.availability(), {
    available: false,
    provider: 'openai',
    model: 'gpt-test',
    reason: 'OPENAI_API_KEY is not set',
  });
});

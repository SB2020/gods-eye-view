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
    assert.equal(requests[1].input.at(-1).type, 'function_call_output');
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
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

import { createHash } from 'node:crypto';

function sha256(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** The only primary-agent tool in this slice: a read-only persisted context inspection. */
export function createMissionContextTool(mission) {
  return {
    definition: {
      type: 'function',
      name: 'inspect_mission_context',
      description: 'Read the immutable God’s Eye context snapshot attached to this mission.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      },
      strict: true,
    },
    async execute(name, args) {
      if (name !== 'inspect_mission_context') throw new Error(`Unknown Jarvis tool: ${name}`);
      if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) {
        throw new Error('inspect_mission_context accepts no arguments');
      }
      return {
        mission_id: mission.mission_id,
        context_sha256: sha256(mission.context),
        captured_at: mission.context?.captured_at || null,
        source: mission.context?.source || 'gods-eye-view',
        context: mission.context,
      };
    },
  };
}

const MISSION_SCHEMA_VERSION = 2;
const MAX_OBJECTIVE_CHARS = 2_000;
const MAX_DIRECTIVE_CHARS = 8_000;
const MAX_TITLE_CHARS = 160;
const MAX_CONTEXT_BYTES = 256 * 1024;
const MAX_LIST_ITEMS = 32;
const MAX_LIST_ITEM_CHARS = 160;
const MISSION_ID_PATTERN = /^mission_[a-z0-9_-]{8,80}$/;
const DEFAULT_KNOWLEDGE_REQUIREMENTS = Object.freeze([
  'iia_framework',
  'narrative_model',
  'repository_links',
]);

export class MissionValidationError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'MissionValidationError';
    this.statusCode = statusCode;
  }
}

/** Return whether a value is a plain JSON object. */
export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Validate a mission id before it is used in a filesystem path. */
export function isMissionId(value) {
  return MISSION_ID_PATTERN.test(String(value || ''));
}

/** Normalize user-controlled text with a hard size bound. */
export function boundedText(value, field, maxChars, { required = false } = {}) {
  const text = String(value ?? '').trim();
  if (required && !text) throw new MissionValidationError(`${field} is required`);
  if (text.length > maxChars) {
    throw new MissionValidationError(`${field} exceeds ${maxChars} characters`);
  }
  return text;
}

/** Normalize a short, bounded list of strings. */
export function boundedStringList(value, field) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new MissionValidationError(`${field} must be an array`);
  if (value.length > MAX_LIST_ITEMS) {
    throw new MissionValidationError(`${field} exceeds ${MAX_LIST_ITEMS} items`);
  }
  return [...new Set(value.map((item) => (
    boundedText(item, `${field} item`, MAX_LIST_ITEM_CHARS, { required: true })
  )))];
}

/** Clone a JSON payload and reject values that cannot be persisted honestly. */
export function cloneJsonObject(value, field, { maxBytes = MAX_CONTEXT_BYTES } = {}) {
  if (!isPlainObject(value)) throw new MissionValidationError(`${field} must be an object`);
  let encoded;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new MissionValidationError(`${field} must be JSON serializable`);
  }
  if (encoded === undefined) throw new MissionValidationError(`${field} must be JSON serializable`);
  if (Buffer.byteLength(encoded, 'utf8') > maxBytes) {
    throw new MissionValidationError(`${field} exceeds ${maxBytes} bytes`);
  }
  return JSON.parse(encoded);
}

/** Create a validated, durable mission record from an API request. */
export function createMissionRecord(input, {
  missionId,
  now = new Date(),
  eventLogPath,
} = {}) {
  if (!isPlainObject(input)) throw new MissionValidationError('request body must be an object');
  if (!isMissionId(missionId)) throw new MissionValidationError('mission id is invalid');
  const objective = boundedText(input.objective, 'objective', MAX_OBJECTIVE_CHARS, { required: true });
  const title = input.title
    ? boundedText(input.title, 'title', MAX_TITLE_CHARS, { required: true })
    : objective.slice(0, MAX_TITLE_CHARS).trim();
  const context = cloneJsonObject(input.context, 'context');
  const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();

  return {
    schema_version: MISSION_SCHEMA_VERSION,
    mission_id: missionId,
    title,
    objective,
    operator_directive: boundedText(
      input.operator_directive,
      'operator_directive',
      MAX_DIRECTIVE_CHARS,
    ),
    status: 'active',
    context,
    requested_outputs: boundedStringList(input.requested_outputs, 'requested_outputs'),
    allowed_tools: boundedStringList(input.allowed_tools, 'allowed_tools'),
    forbidden_actions: boundedStringList(
      input.forbidden_actions ?? ['publish', 'external_action'],
      'forbidden_actions',
    ),
    approval_points: boundedStringList(input.approval_points, 'approval_points'),
    knowledge_requirements: boundedStringList(
      input.knowledge_requirements ?? DEFAULT_KNOWLEDGE_REQUIREMENTS,
      'knowledge_requirements',
    ),
    knowledge_versions: [],
    created_at: timestamp,
    updated_at: timestamp,
    event_log_path: eventLogPath,
  };
}

export { MISSION_SCHEMA_VERSION };

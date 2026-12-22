import { LLM_ENTITY_TYPES, type LlmEntityType } from './types.js';
import { LlmError } from './client.js';

// The shape the model is asked for, and the checks on what comes back. A reply is data from an untrusted
// source (it was shaped by the document), so every field is typed, trimmed and capped here.

export const MAX_ENTITIES_PER_REPLY = 300;
export const MAX_RELATIONS_PER_REPLY = 600;
const MAX_QUOTES = 20;
const MAX_ALIASES = 10;
export const MAX_QUOTE_CHARS = 300;

export interface ReplyEntity {
  name: string;
  type: LlmEntityType;
  aliases: string[];
  description: string;
  quotes: string[];
}
export interface ReplyRelation {
  source: string;
  target: string;
  predicate: string;
  quote: string;
}
export interface Reply {
  entities: ReplyEntity[];
  relations: ReplyRelation[];
}

/** JSON Schema for the structured output. Strict: no extra properties. */
export const REPLY_SCHEMA = {
  type: 'object',
  properties: {
    entities: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          type: { type: 'string', enum: [...LLM_ENTITY_TYPES] },
          aliases: { type: 'array', items: { type: 'string' } },
          description: { type: 'string' },
          quotes: { type: 'array', items: { type: 'string' } },
        },
        required: ['name', 'type', 'aliases', 'description', 'quotes'],
        additionalProperties: false,
      },
    },
    relations: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          source: { type: 'string' },
          target: { type: 'string' },
          predicate: { type: 'string' },
          quote: { type: 'string' },
        },
        required: ['source', 'target', 'predicate', 'quote'],
        additionalProperties: false,
      },
    },
  },
  required: ['entities', 'relations'],
  additionalProperties: false,
} as const;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const strings = (v: unknown, max: number, each: number): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => x.trim().slice(0, each)).filter((x) => x !== '').slice(0, max) : [];

/** Check a model reply. Items of the wrong shape are dropped, sizes are capped; a reply that is not an object is an error. */
export function parseReply(value: unknown): Reply {
  if (!isObject(value) || !Array.isArray(value.entities) || (value.relations !== undefined && !Array.isArray(value.relations))) {
    throw new LlmError('invalid', 'The reply did not have the expected shape.');
  }
  const entities: ReplyEntity[] = [];
  for (const raw of value.entities) {
    if (entities.length >= MAX_ENTITIES_PER_REPLY) break;
    if (!isObject(raw)) continue;
    const name = text(raw.name, 200);
    if (name === '') continue;
    const type = (LLM_ENTITY_TYPES as readonly unknown[]).includes(raw.type) ? (raw.type as LlmEntityType) : 'term';
    entities.push({
      name,
      type,
      aliases: strings(raw.aliases, MAX_ALIASES, 200),
      description: text(raw.description, 300),
      quotes: strings(raw.quotes, MAX_QUOTES, MAX_QUOTE_CHARS),
    });
  }
  const relations: ReplyRelation[] = [];
  for (const raw of (value.relations as unknown[] | undefined) ?? []) {
    if (relations.length >= MAX_RELATIONS_PER_REPLY) break;
    if (!isObject(raw)) continue;
    const source = text(raw.source, 200);
    const target = text(raw.target, 200);
    const predicate = text(raw.predicate, 100);
    const quote = text(raw.quote, MAX_QUOTE_CHARS);
    if (source === '' || target === '' || predicate === '' || quote === '') continue;
    relations.push({ source, target, predicate, quote });
  }
  return { entities, relations };
}

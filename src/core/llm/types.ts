// Shapes shared by the LLM extractor. Browser-safe: no Node built-ins, no SDK import.

export type LlmEntityType = 'concept' | 'person' | 'organization' | 'place' | 'term';
export const LLM_ENTITY_TYPES: readonly LlmEntityType[] = ['concept', 'person', 'organization', 'place', 'term'];

export interface LlmMention {
  /** 1-based line in the document where the quote starts. */
  line: number;
  /** A quote that occurs in the document text. */
  evidence: string;
}

export interface LlmEntityResult {
  name: string;
  type: LlmEntityType;
  aliases: string[];
  description: string;
  mentions: LlmMention[];
}

export interface LlmRelationResult {
  /** Names of two entities in the same result. */
  source: string;
  target: string;
  /** What links them, such as "founded". */
  predicate: string;
  line: number;
  evidence: string;
}

/** A checked extraction for one document, ready to become graph references. */
export interface LlmExtraction {
  model: string;
  entities: LlmEntityResult[];
  relations: LlmRelationResult[];
  /** Things worth telling the user, such as "2 of 5 parts failed". */
  notes: string[];
}

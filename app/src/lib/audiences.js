/**
 * The five predefined audience profiles from the explain2 spec.
 * Each profile tells the model who is reading and what they care about.
 */
export const AUDIENCES = {
  executive: {
    label: 'Executive',
    guidance:
      'Reads in under a minute. Cares about what is happening, why it matters to the business, and what is at risk. No implementation detail unless it changes a decision.',
    length: 'The shortest version. The explanation in 2 sentences. Every other section at most 1 sentence, or empty if it adds nothing for this reader. No glossary unless a term will come up in their meetings.',
    limits: { explanation: 2, section: 1 },
  },
  'product-manager': {
    label: 'Product manager',
    guidance:
      'Owns scope and priorities. Cares about what users get, what is in and out of scope, progress, blockers and trade-offs. Comfortable with product terms, not with code.',
    length: 'The explanation in 3 to 4 sentences. Other sections 1 to 3 sentences each.',
    limits: { explanation: 4, section: 3 },
  },
  'business-stakeholder': {
    label: 'Business stakeholder',
    guidance:
      'Works in sales, marketing, finance, operations or similar. Cares about features, timing and impact on their area. Avoid all engineering jargon.',
    length: 'The explanation in 2 to 3 sentences. Other sections 1 to 2 sentences each.',
    limits: { explanation: 3, section: 2 },
  },
  'customer-support': {
    label: 'Customer support',
    guidance:
      'Talks to customers. Cares about what customers will notice, symptoms, workarounds and what to tell them. Never expose internal implementation details, secrets or credentials.',
    length: 'The explanation in 2 to 3 sentences. Who it affects up to 4 sentences (what customers notice, workarounds, what to tell them). Other sections 1 to 2 sentences each.',
    limits: { explanation: 3, section: 2, customerImpact: 4 },
  },
  'project-manager': {
    label: 'Project manager',
    guidance:
      'Tracks delivery. Cares about status, dependencies, blockers, dates and who is doing what. Moderate technical familiarity.',
    length: 'The explanation in 2 to 3 sentences. Where it stands and what could go wrong up to 4 sentences each. Other sections 1 to 2 sentences each.',
    limits: { explanation: 3, section: 2, progress: 4, risks: 4 },
  },
};

export const DEFAULT_AUDIENCE = 'product-manager';

/** Returns a valid audience key, falling back to the default. */
export function normaliseAudience(value) {
  return value && AUDIENCES[value] ? value : DEFAULT_AUDIENCE;
}

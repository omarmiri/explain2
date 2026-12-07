/**
 * The five predefined audience profiles from the explain2 spec.
 * Each profile tells the model who is reading and what they care about.
 */
export const AUDIENCES = {
  executive: {
    label: 'Executive',
    guidance:
      'Reads in under a minute. Cares about what is happening, why it matters to the business, and what is at risk. No implementation detail unless it changes a decision.',
  },
  'product-manager': {
    label: 'Product manager',
    guidance:
      'Owns scope and priorities. Cares about what users get, what is in and out of scope, progress, blockers and trade-offs. Comfortable with product terms, not with code.',
  },
  'business-stakeholder': {
    label: 'Business stakeholder',
    guidance:
      'Works in sales, marketing, finance, operations or similar. Cares about features, timing and impact on their area. Avoid all engineering jargon.',
  },
  'customer-support': {
    label: 'Customer support',
    guidance:
      'Talks to customers. Cares about what customers will notice, symptoms, workarounds and what to tell them. Never expose internal implementation details, secrets or credentials.',
  },
  'project-manager': {
    label: 'Project manager',
    guidance:
      'Tracks delivery. Cares about status, dependencies, blockers, dates and who is doing what. Moderate technical familiarity.',
  },
};

export const DEFAULT_AUDIENCE = 'product-manager';

/** Returns a valid audience key, falling back to the default. */
export function normaliseAudience(value) {
  return value && AUDIENCES[value] ? value : DEFAULT_AUDIENCE;
}

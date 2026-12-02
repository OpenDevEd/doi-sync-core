const CROSSREF_CONTRIBUTOR_ROLES = new Set([
  'author',
  'chair',
  'other',
  'editor',
  'reader',
  'review-assistant',
  'reviewer',
  'reviewer-external',
  'stats-reviewer',
  'translator'
]);

/** People Crossref has no role for, who are left out of its record rather than named as authors: a thesis's supervisor. */
const NOT_IN_CROSSREF = new Set(['supervisor']);

export const inCrossref = (creatorType: string | undefined) => !NOT_IN_CROSSREF.has(creatorType?.trim().toLowerCase() ?? '');

export function crossrefContributorRole(value: string | undefined): string {
  const normalized = value?.trim().toLowerCase() ?? '';
  return CROSSREF_CONTRIBUTOR_ROLES.has(normalized) ? normalized : 'author';
}

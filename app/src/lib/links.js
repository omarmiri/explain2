/** The two issue ids of an issue-link event, wherever this payload version puts them. */
export function linkIssueIds(event) {
  const link = event?.issueLink || event || {};
  const ids = [
    link.sourceIssueId,
    link.destinationIssueId,
    link.sourceIssue?.id,
    link.destinationIssue?.id,
    link.inwardIssue?.id,
    link.outwardIssue?.id,
  ];
  return [...new Set(ids.filter((x) => x != null && x !== '').map(String))];
}

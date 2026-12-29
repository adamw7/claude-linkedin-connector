const link = (urn: string) => `https://www.linkedin.com/feed/update/${encodeURIComponent(urn)}`;

/**
 * A Shares.csv as LinkedIn's data export writes it, going by what others who read them describe, as LinkedIn doesn't: each line
 * of a post is in quotes of its own within the cell.
 */
export const SHARES_CSV = [
  'Date,ShareLink,ShareCommentary,SharedUrl,MediaUrl,Visibility',
  `2026-03-02 08:30:15,${link('urn:li:share:7300000000000000003')},"Hiring in Łódź!""\n""""\n""Two ""senior"" roles, one team.""\n""Apply by Friday",,,MEMBER_NETWORK`,
  `2025-10-20 14:00:00,${link('urn:li:ugcPost:7300000000000000002')},"Our Q3 results, in short",https://example.com/q3,,MEMBER_NETWORK`,
  `2024-01-05 10:00:00,${link('urn:li:share:7300000000000000001')},,,https://media.licdn.com/a.jpg,MEMBER_NETWORK`,
].join('\r\n');

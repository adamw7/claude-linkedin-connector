import { describe, expect, it } from 'vitest';
import { UserInputError } from '../src/errors.js';
import { commentUrl, encodeKey, isOrganizationUrn, organizationUrn, parseComment, parseCommentId, parseCommentThread, parsePostReference, parseWholePost, personUrn, postUrl } from '../src/linkedin/urn.js';

describe('parsePostReference', () => {
  it.each([
    ['urn:li:share:7123456789012345678', 'urn:li:share:7123456789012345678'],
    ['urn:li:ugcPost:7123456789012345678', 'urn:li:ugcPost:7123456789012345678'],
    ['  urn:li:activity:7123456789012345678 ', 'urn:li:activity:7123456789012345678'],
    ['https://www.linkedin.com/feed/update/urn:li:share:7123456789012345678/', 'urn:li:share:7123456789012345678'],
    ['https://www.linkedin.com/feed/update/urn%3Ali%3AugcPost%3A7123456789012345678?utm_source=share', 'urn:li:ugcPost:7123456789012345678'],
    ['https://www.linkedin.com/posts/ada-lovelace_engines-activity-7123456789012345678-AbCd?utm_source=x', 'urn:li:activity:7123456789012345678'],
    ['https://www.linkedin.com/posts/ada-lovelace_engines-ugcPost-7123456789012345678-AbCd', 'urn:li:ugcPost:7123456789012345678'],
    [
      '<iframe src="https://www.linkedin.com/embed/feed/update/urn:li:share:7123456789012345678?collapsed=1" height="543" width="504" frameborder="0" allowfullscreen="" title="Embedded post"></iframe>',
      'urn:li:share:7123456789012345678',
    ],
  ])('parses %s', (input, expected) => {
    expect(parsePostReference(input)).toBe(expected);
  });

  it.each([
    // The address of a post starts with words of its text, which can look like an ID; its own ID is the last one.
    ['https://www.linkedin.com/posts/acme_our-market-share-2026010112-activity-7123456789012345678-AbCd', 'urn:li:activity:7123456789012345678'],
    // What follows the address can name another post, or the same one by another URN.
    [
      'https://www.linkedin.com/posts/ada_engines-activity-7123456789012345678-AbCd?dashCommentUrn=urn%3Ali%3Afsd_comment%3A%287999%2Curn%3Ali%3Aactivity%3A7999999999999999999%29',
      'urn:li:activity:7123456789012345678',
    ],
    ['https://www.linkedin.com/posts/ada_engines-share-7123456789012345678-AbCd#urn:li:activity:7999999999999999999', 'urn:li:share:7123456789012345678'],
    [
      'https://www.linkedin.com/feed/update/urn:li:activity:7123456789012345678?commentUrn=urn%3Ali%3Acomment%3A%28urn%3Ali%3Aactivity%3A7999999999999999999%2C1%29',
      'urn:li:activity:7123456789012345678',
    ],
    // Some addresses have the post only there.
    ['https://www.linkedin.com/feed/?highlightedUpdateUrn=urn%3Ali%3Aactivity%3A7123456789012345678&origin=x', 'urn:li:activity:7123456789012345678'],
    // A comment's URN, as its link has it.
    ['urn:li:comment:(ugcPost:7123456789012345678,7999)', 'urn:li:ugcPost:7123456789012345678'],
    [
      'https://www.linkedin.com/login?session_redirect=https%3A%2F%2Fwww.linkedin.com%2Fposts%2Fada_market-share-2026010112-activity-7123456789012345678-AbCd%3FcommentUrn%3Durn%3Ali%3Aactivity%3A7999999999999999999',
      'urn:li:activity:7123456789012345678',
    ],
    // The first of several addresses, with or without a question before it.
    [
      'Like this? https://www.linkedin.com/posts/ada_engines-activity-7123456789012345678-AbCd or https://www.linkedin.com/posts/ada_looms-activity-7999999999999999999-EfGh',
      'urn:li:activity:7123456789012345678',
    ],
  ])('takes the post %s leads to, not another one it mentions', (input, expected) => {
    expect(parsePostReference(input)).toBe(expected);
  });

  it('rejects things that are not posts', () => {
    expect(() => parsePostReference('https://www.linkedin.com/in/ada')).toThrow(UserInputError);
    expect(() => parsePostReference('12345')).toThrow(UserInputError);
  });

  it.each(['https://lnkd.in/eXAmPLe', 'http://LNKD.in/p/eXAmPLe', ' lnkd.in/eXAmPLe '])('says why the short link %s is not enough', (link) => {
    expect(() => parsePostReference(link)).toThrow(
      new UserInputError(
        `"${link}" is a short link, which doesn't say which post it leads to. Open it in a browser and pass the address of the post it opens, ` +
          'or the embed code from "Embed this post" in the post\'s menu.',
      ),
    );
  });

  it('takes only lnkd.in for a short link', () => {
    for (const input of ['https://example.com/lnkd.in/x', 'https://lnkd.in.example/x', 'https://lnkdxin/x']) {
      expect(() => parsePostReference(input)).toThrow(`Could not find a LinkedIn post in "${input}".`);
    }
  });
});

describe('URN helpers', () => {
  it('builds person and organization URNs', () => {
    expect(personUrn('abc123')).toBe('urn:li:person:abc123');
    expect(personUrn('urn:li:person:abc123')).toBe('urn:li:person:abc123');
    expect(organizationUrn('2414183')).toBe('urn:li:organization:2414183');
    expect(organizationUrn('urn:li:organization:2414183')).toBe('urn:li:organization:2414183');
    expect(() => organizationUrn('acme')).toThrow(UserInputError);
  });

  it('tells Pages from members', () => {
    expect(isOrganizationUrn('urn:li:organization:2414183')).toBe(true);
    expect(isOrganizationUrn('urn:li:person:abc123')).toBe(false);
    // Only a URN: an ID or an address is not one yet.
    expect(isOrganizationUrn('2414183')).toBe(false);
    expect(isOrganizationUrn('see urn:li:organization:2414183')).toBe(false);
  });

  it("finds a Page's organization ID in the address of its admin view, and says where to look for it", () => {
    for (const address of [
      'https://www.linkedin.com/company/2414183/admin/dashboard/',
      ' linkedin.com/company/2414183 ',
      'https://www.LinkedIn.com/company/2414183?viewAsMember=true',
      'https://www.linkedin.com/company/2414183#about',
    ]) {
      expect(organizationUrn(address), address).toBe('urn:li:organization:2414183');
    }
    // The public address of most Pages has a name instead, and a longer number is not the ID.
    for (const address of ['https://www.linkedin.com/company/acme-corp/', 'https://www.linkedin.com/company/2414183acme/']) {
      expect(() => organizationUrn(address), address).toThrow(
        new UserInputError(
          `"${address}" is not a LinkedIn organization ID. Open the Page's admin view on linkedin.com: its address, linkedin.com/company/<ID>/admin/, ` +
            'holds the ID. Pass that number, that address, or urn:li:organization:<ID>.',
        ),
      );
    }
  });

  it('finds the number of a comment in what creating it returned, or in a link to it', () => {
    for (const comment of [
      ' 7123 ',
      'urn:li:comment:(urn:li:activity:9,7123)',
      'https://www.linkedin.com/feed/update/urn:li:activity:9?commentUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C7123%29&dashCommentUrn=x',
      // A link to a reply names the comment it answers too, which must not be the one deleted.
      'https://www.linkedin.com/feed/update/urn:li:activity:9?commentUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C5%29&dashReplyUrn=x&replyUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C7123%29',
      'https://www.linkedin.com/feed/update/urn:li:activity:9?replyUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C7123%29&commentUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C5%29',
      // The newer form of the same URNs has the number first.
      'urn:li:fsd_comment:(7123,urn:li:activity:9)',
      'https://www.linkedin.com/feed/update/urn:li:activity:9?dashCommentUrn=urn%3Ali%3Afsd_comment%3A%287123%2Curn%3Ali%3Aactivity%3A9%29',
      'https://www.linkedin.com/feed/update/urn:li:activity:9?commentUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C5%29&dashReplyUrn=urn%3Ali%3Afsd_comment%3A%287123%2Curn%3Ali%3Aactivity%3A9%29',
    ]) {
      expect(parseCommentId(comment), comment).toBe('7123');
    }
    for (const comment of ['', 'my comment', 'urn:li:share:7123', '7123/../8', 'https://www.linkedin.com/feed/update/urn:li:activity:9/', 'https://www.linkedin.com/feed/update/urn:li:activity:9?replyUrn=&commentUrn=urn:li:comment:(activity:9,5)', 'https://www.linkedin.com/feed/update/urn:li:activity:9?dashReplyUrn=x&commentUrn=urn:li:comment:(activity:9,5)']) {
      expect(() => parseCommentId(comment), comment).toThrow(
        new UserInputError(
          `Could not find a LinkedIn comment in "${comment}". Pass the commentId linkedin_comment_on_post returned, or the link from "Copy link to comment" in the comment's menu on linkedin.com.`,
        ),
      );
    }
  });

  it('finds the comment a reply goes under, with its thread, in what creating it returned or in a link', () => {
    const post = 'https://www.linkedin.com/feed/update/urn:li:activity:9';
    for (const comment of [
      ' urn:li:comment:(urn:li:activity:9,7123) ',
      'urn:li:comment:(activity:9,7123)',
      `${post}?commentUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C7123%29&dashCommentUrn=x`,
      `${post}?dashCommentUrn=urn%3Ali%3Afsd_comment%3A%287123%2Curn%3Ali%3Aactivity%3A9%29`,
      // LinkedIn has one level of replies, so a reply to a reply goes under the comment that one answers.
      `${post}?commentUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C7123%29&replyUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C5%29`,
      `${post}?replyUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C5%29&commentUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C7123%29`,
      `${post}?dashCommentUrn=urn%3Ali%3Afsd_comment%3A%287123%2Curn%3Ali%3Aactivity%3A9%29&dashReplyUrn=urn%3Ali%3Afsd_comment%3A%285%2Curn%3Ali%3Aactivity%3A9%29`,
    ]) {
      expect(parseCommentThread(comment, 'reply to'), comment).toEqual({ urn: 'urn:li:comment:(urn:li:activity:9,7123)', id: '7123', thread: 'urn:li:activity:9' });
    }
    expect(parseCommentThread('urn:li:comment:(ugcPost:9,7123)', 'reply to')).toEqual({ urn: 'urn:li:comment:(urn:li:ugcPost:9,7123)', id: '7123', thread: 'urn:li:ugcPost:9' });
    expect(parseCommentThread('urn:li:comment:(urn:li:share:9,7123)', 'reply to').thread).toBe('urn:li:share:9');
    for (const comment of ['', '7123', 'my comment', 'urn:li:share:9', 'urn:li:comment:(urn:li:activity:9)', 'urn:li:comment:(urn:li:person:9,7123)', `${post}/`]) {
      expect(() => parseCommentThread(comment, 'reply to'), comment).toThrow(
        new UserInputError(
          `Could not tell which comment "${comment}" is. To reply to a comment, pass its whole commentId, urn:li:comment:(…), ` +
            'or the link from "Copy link to comment" in the comment\'s menu on linkedin.com.',
        ),
      );
    }
  });

  it('finds the comment to react to, which for a link to a reply is that reply', () => {
    const post = 'https://www.linkedin.com/feed/update/urn:li:activity:9';
    const comment = { urn: 'urn:li:comment:(urn:li:activity:9,7123)', id: '7123', thread: 'urn:li:activity:9' };
    for (const link of [
      ' urn:li:comment:(urn:li:activity:9,7123) ',
      'urn:li:fsd_comment:(7123,urn:li:activity:9)',
      `${post}?commentUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C7123%29`,
      `${post}?dashCommentUrn=urn%3Ali%3Afsd_comment%3A%287123%2Curn%3Ali%3Aactivity%3A9%29`,
      // Without the comment it answers, a reply's link still says which reply it is.
      `${post}?replyUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C7123%29`,
    ]) {
      expect(parseComment(link, 'react to'), link).toEqual(comment);
    }
    const reply = { urn: 'urn:li:comment:(urn:li:activity:9,5)', id: '5', thread: 'urn:li:activity:9', parentId: '7123' };
    for (const link of [
      `${post}?commentUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C7123%29&replyUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C5%29`,
      `${post}?replyUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C5%29&commentUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C7123%29`,
      `${post}?dashCommentUrn=urn%3Ali%3Afsd_comment%3A%287123%2Curn%3Ali%3Aactivity%3A9%29&dashReplyUrn=urn%3Ali%3Afsd_comment%3A%285%2Curn%3Ali%3Aactivity%3A9%29`,
    ]) {
      expect(parseComment(link, 'react to'), link).toEqual(reply);
    }
    // Never the comment it answers instead.
    const unreadable = `${post}?commentUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C7123%29&replyUrn=x`;
    for (const other of ['7123', 'my comment', `${post}/`, unreadable]) {
      expect(() => parseComment(other, 'react to'), other).toThrow(
        new UserInputError(
          `Could not tell which comment "${other}" is. To react to a comment, pass its whole commentId, urn:li:comment:(…), ` +
            'or the link from "Copy link to comment" in the comment\'s menu on linkedin.com.',
        ),
      );
    }
  });

  it('links to a comment as LinkedIn does', () => {
    const link = 'https://www.linkedin.com/feed/update/urn:li:activity:9/?commentUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C7123%29';
    const comment = parseCommentThread(link, 'reply to');
    expect(commentUrl(comment)).toBe(link);
    const reply = `${link}&replyUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C5%29`;
    expect(commentUrl(parseComment(reply, 'react to'))).toBe(reply);
    expect(encodeKey(comment.urn)).toBe('urn%3Ali%3Acomment%3A%28urn%3Ali%3Aactivity%3A9%2C7123%29');
  });

  it('takes a link to a comment or a reply for the post it is on only when asked to', () => {
    const post = 'https://www.linkedin.com/feed/update/urn:li:activity:9';
    for (const plain of ['urn:li:share:9', `${post}/`, `${post}?utm_source=share&utm_medium=member_desktop`, 'https://www.linkedin.com/posts/ada_comment-activity-7123456789012345678-AbCd']) {
      expect(parseWholePost(plain, 'No comments.'), plain).toBe(parsePostReference(plain));
    }
    for (const comment of [
      'urn:li:comment:(urn:li:activity:9,7123)',
      'urn:li:comment:(activity:9,7123)',
      `${post}?commentUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C7123%29`,
      `${post}?dashCommentUrn=urn%3Ali%3Afsd_comment%3A%287123%2Curn%3Ali%3Aactivity%3A9%29`,
      `${post}?replyUrn=urn%3Ali%3Acomment%3A%28activity%3A9%2C7123%29`,
    ]) {
      expect(parsePostReference(comment), comment).toBe('urn:li:activity:9');
      expect(() => parseWholePost(comment, 'No comments.'), comment).toThrow(
        new UserInputError(`That is a link to a comment, not to the post it is on. No comments. If the user means the post itself, pass its own address: ${post}/`),
      );
    }
    expect(() => parseWholePost('my post', 'No comments.')).toThrow(/^Could not find a LinkedIn post/);
  });

  it('links to a post', () => {
    expect(postUrl('urn:li:share:1')).toBe('https://www.linkedin.com/feed/update/urn:li:share:1/');
  });
});

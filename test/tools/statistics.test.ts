import { describe, expect, it } from 'vitest';
import { ADA, call, DEFAULT_SCOPES, EMBED_HINT, failsWith, FakeClock, type Harness, harness, LIST_PAGES_SCOPES, newHistory, offeredTools, PAGE_SCOPES, PROFILE_STATISTICS_SCOPES, STATISTICS_SCOPES, withWebAndFiles } from '../helpers/connector.js';
import { fetchFailed } from '../helpers/fake-linkedin.js';

withWebAndFiles();

describe('linkedin_get_post_statistics', () => {
  const asked = (h: Harness) => h.linkedin.find('GET', '/rest/memberCreatorPostAnalytics').map(({ url }) => `${url.searchParams.get('entity')} ${url.searchParams.get('queryType')} ${url.searchParams.get('dateRange')}`);

  it('says how a post did', async () => {
    const h = await harness({ scopes: STATISTICS_SCOPES });
    // The fake counts the letters of what LinkedIn calls the metric.
    expect((await call(h, 'linkedin_get_post_statistics', { post: 'https://www.linkedin.com/feed/update/urn:li:share:42/' })).data).toEqual({
      postUrn: 'urn:li:share:42',
      url: 'https://www.linkedin.com/feed/update/urn:li:share:42/',
      statistics: { impressions: 10, membersReached: 15, reactions: 8, comments: 7, reposts: 7 },
    });
    expect(asked(h).sort()).toEqual(['COMMENT', 'IMPRESSION', 'MEMBERS_REACHED', 'REACTION', 'RESHARE'].map((metric) => `(share:urn:li:share:42) ${metric} null`));
  });

  it('says how all posts did in a period, whose last day counts too', async () => {
    const h = await harness({ scopes: STATISTICS_SCOPES });
    const args = { from: '2026-10-01', to: '2026-12-31', metrics: ['followersGained', 'followersGained', 'linkClicks'] };
    expect((await call(h, 'linkedin_get_post_statistics', args)).data).toEqual({ from: '2026-10-01', to: '2026-12-31', statistics: { followersGained: 28, linkClicks: 11 } });
    const period = '(start:(day:1,month:10,year:2026),end:(day:1,month:1,year:2027))';
    expect(asked(h)).toEqual([`null FOLLOWER_GAINED_FROM_CONTENT ${period}`, `null LINK_CLICKS ${period}`]);
    // Claude sometimes passes "" for an argument it leaves out.
    expect((await call(h, 'linkedin_get_post_statistics', { post: '', metrics: ['saves', 'sends', 'premiumButtonClicks', 'profileViews'] })).data).toEqual({
      statistics: { saves: 9, sends: 9, premiumButtonClicks: 18, profileViews: 25 },
    });
  });

  const linksOf = (h: Harness) => h.linkedin.requests.map(({ url }) => decodeURIComponent(url.search));

  it('gives the numbers of each day, with their sums, and says which LinkedIn does not count that way', async () => {
    const h = await harness({ scopes: STATISTICS_SCOPES });
    const args = { from: '2026-10-31', to: '2026-11-01', daily: true };
    const days = (counts: object) => ['2026-10-31', '2026-11-01'].map((date) => ({ date, ...counts }));
    expect((await call(h, 'linkedin_get_post_statistics', args)).data).toEqual({
      from: '2026-10-31',
      to: '2026-11-01',
      statistics: { impressions: 20, reactions: 16, comments: 14, reposts: 14 },
      days: days({ impressions: 10, reactions: 8, comments: 7, reposts: 7 }),
      missing: [{ metrics: ['membersReached'], reason: "LinkedIn doesn't count this by day. Leave out daily to get it for the whole period." }],
    });
    // Nor does it count the impressions of a single post by day.
    h.linkedin.requests.length = 0;
    const metrics = ['impressions', 'reactions', 'linkClicks', 'followersGained', 'profileViews', 'saves'];
    expect((await call(h, 'linkedin_get_post_statistics', { ...args, post: 'urn:li:share:42', metrics })).data).toEqual({
      postUrn: 'urn:li:share:42',
      url: 'https://www.linkedin.com/feed/update/urn:li:share:42/',
      from: '2026-10-31',
      to: '2026-11-01',
      statistics: { reactions: 16, saves: 18 },
      days: days({ reactions: 8, saves: 9 }),
      missing: [
        {
          metrics: ['impressions', 'linkClicks', 'followersGained', 'profileViews'],
          reason: "LinkedIn doesn't count this by day for a single post. Leave out daily to get it for the whole period.",
        },
      ],
    });
    expect(asked(h).map((request) => request.split(' ')[1])).toEqual(['REACTION', 'POST_SAVE']);
    expect((await call(h, 'linkedin_get_post_statistics', { ...args, metrics: ['membersReached', 'linkClicks'] })).text).toBe(
      "membersReached, linkClicks: LinkedIn doesn't count this by day. Leave out daily to get it for the whole period.",
    );
  });

  it('puts the days in order, whichever metric names them first', async () => {
    const h = await harness({ scopes: STATISTICS_SCOPES });
    const element = (day: number, count: number) => ({ count, dateRange: { start: { day, month: 1, year: 2026 } } });
    h.linkedin.on('/rest/memberCreatorPostAnalytics', ({ url }) =>
      Response.json({ elements: url.searchParams.get('queryType') === 'REACTION' ? [element(3, 1), element(1, 2)] : [element(2, 4), element(3, 5)] }),
    );
    expect((await call(h, 'linkedin_get_post_statistics', { from: '2026-01-01', to: '2026-01-04', daily: true, metrics: ['reactions', 'comments', 'impressions'] })).data).toMatchObject({
      statistics: { reactions: 3, comments: 9, impressions: 9 },
      days: [
        { date: '2026-01-01', reactions: 2 },
        { date: '2026-01-02', comments: 4, impressions: 4 },
        { date: '2026-01-03', reactions: 1, comments: 5, impressions: 5 },
      ],
    });
  });

  it('gives 92 days at most, from a day it is told', async () => {
    const clock = new FakeClock();
    clock.time = Date.parse('2026-12-31T23:59:59Z');
    const h = await harness({ scopes: STATISTICS_SCOPES, clock });
    const refusal = async (args: object) => (await call(h, 'linkedin_get_post_statistics', { daily: true, metrics: ['reactions'], ...args })).text;
    expect(await refusal({ to: '2026-10-01' })).toBe('Numbers by day need the day to start from: pass from too.');
    const tooMany = 'That is 93 days; one call gives the numbers of 92 at most. Make several, or leave out daily for the sums.';
    expect(await refusal({ from: '2026-01-01', to: '2026-04-03' })).toBe(tooMany);
    expect(await refusal({ from: '2026-09-30' })).toBe(tooMany);
    expect(h.linkedin.requests).toEqual([]);
    expect((await call(h, 'linkedin_get_post_statistics', { daily: true, metrics: ['reactions'], from: '2026-01-01', to: '2026-04-02' })).data!.days).toHaveLength(92);
    // Without a last day, LinkedIn counts until now.
    h.linkedin.on('/rest/memberCreatorPostAnalytics', () => Response.json({ elements: [] }));
    expect((await call(h, 'linkedin_get_post_statistics', { daily: true, metrics: ['reactions'], from: '2026-10-01' })).data).toEqual({ from: '2026-10-01', statistics: {}, days: [] });
    expect(linksOf(h).at(-1)).toBe('?q=me&queryType=REACTION&aggregation=DAILY&dateRange=(start:(day:1,month:10,year:2026))');
  });

  it('counts no days that are still to come', async () => {
    const clock = new FakeClock();
    clock.time = Date.parse('2026-12-30T12:00:00Z');
    const h = await harness({ scopes: [...STATISTICS_SCOPES, ...LIST_PAGES_SCOPES], clock });
    h.linkedin.pageRoles = [['5', 'ADMINISTRATOR']];
    const statistics = (args: object) => call(h, 'linkedin_get_post_statistics', { metrics: ['reactions'], ...args });
    for (const args of [{ from: '2026-12-31' }, { from: '2026-12-31', daily: true }, { from: '2027-02-01', to: '2027-02-05' }, { from: '2026-12-31', organization: '5' }]) {
      expect(await statistics(args)).toEqual(failsWith(`${args.from} is still to come. Pass an earlier day as from.`));
    }
    expect(h.linkedin.requests).toEqual([]);

    const untilToday = '(start:(day:29,month:12,year:2026),end:(day:31,month:12,year:2026))';
    expect((await statistics({ from: '2026-12-29', to: '2027-01-31', daily: true })).data).toEqual({
      from: '2026-12-29', to: '2026-12-30', statistics: { reactions: 16 }, days: [{ date: '2026-12-29', reactions: 8 }, { date: '2026-12-30', reactions: 8 }],
    });
    expect((await statistics({ from: '2026-12-29', to: '2026-12-31' })).data).toEqual({ from: '2026-12-29', to: '2026-12-30', statistics: { reactions: 8 } });
    expect(asked(h)).toEqual(Array(2).fill(`null REACTION ${untilToday}`));
    expect((await statistics({ from: '2026-12-30', to: '2026-12-31', organization: '5' })).data).toEqual({ organization: 'urn:li:organization:5', from: '2026-12-30', to: '2026-12-30', statistics: { reactions: 5 } });
    // No more days than there have been, though more were asked for.
    expect((await statistics({ from: '2026-10-01', to: '2027-03-01', daily: true })).data!.days).toHaveLength(91);
  });

  it('keeps the numbers it got when LinkedIn refuses another, and asks no more once its limit is reached', async () => {
    const h = await harness({ scopes: STATISTICS_SCOPES });
    const refused = new Map([['COMMENT', 400]]);
    h.linkedin.on('/rest/memberCreatorPostAnalytics', ({ url }) => {
      const status = refused.get(url.searchParams.get('queryType')!);
      return status === undefined ? undefined : Response.json({ message: 'Not now' }, { status });
    });
    const metrics = ['impressions', 'comments', 'reactions', 'reposts', 'saves', 'sends', 'linkClicks', 'profileViews'];
    expect(await call(h, 'linkedin_get_post_statistics', { metrics: metrics.slice(0, 4) })).toMatchObject({
      isError: false,
      data: { statistics: { impressions: 10, reactions: 8, reposts: 7 }, missing: [{ metrics: ['comments'], reason: 'LinkedIn rejected the request (HTTP 400): Not now.' }] },
    });
    // Four at a time: the first four are under way when the limit is reached, and the others are never sent.
    refused.set('IMPRESSION', 429);
    h.linkedin.requests.length = 0;
    const { data } = await call(h, 'linkedin_get_post_statistics', { metrics, refresh: true });
    expect(asked(h)).toHaveLength(4);
    expect(data).toEqual({
      statistics: { reactions: 8, reposts: 7 },
      missing: [
        {
          metrics: ['impressions', 'saves', 'sends', 'linkClicks', 'profileViews'],
          reason: "LinkedIn's rate limit was reached. Try again in a few minutes. If that doesn't help, today's requests are used up: LinkedIn counts them anew from midnight UTC.",
        },
        { metrics: ['comments'], reason: 'LinkedIn rejected the request (HTTP 400): Not now.' },
      ],
    });
  });

  it('names what is missing in the order it was asked for, and leaves out what LinkedIn says nothing about', async () => {
    const h = await harness({ scopes: STATISTICS_SCOPES });
    h.linkedin.on('/rest/memberCreatorPostAnalytics', async ({ url }) => {
      const metric = url.searchParams.get('queryType');
      if (metric === 'REACTION') return Response.json({ elements: [] });
      if (metric === 'IMPRESSION') return undefined;
      // The first asked for is the last to fail.
      if (metric === 'COMMENT') await new Promise((resolve) => setTimeout(resolve, 50));
      return Response.json({ message: `No ${metric}` }, { status: 400 });
    });
    expect((await call(h, 'linkedin_get_post_statistics', { metrics: ['comments', 'reposts', 'reactions', 'impressions'] })).data).toEqual({
      statistics: { impressions: 10 },
      missing: [
        { metrics: ['comments'], reason: 'LinkedIn rejected the request (HTTP 400): No COMMENT.' },
        { metrics: ['reposts'], reason: 'LinkedIn rejected the request (HTTP 400): No RESHARE.' },
      ],
    });
  });

  it('says why a number is missing when LinkedIn cannot be reached for it, but fails when the sign-in is over', async () => {
    const lost = await harness({ scopes: STATISTICS_SCOPES });
    lost.linkedin.on('/rest/memberCreatorPostAnalytics', ({ url }) => {
      if (url.searchParams.get('queryType') === 'REACTION') throw fetchFailed('ENOTFOUND');
      if (url.searchParams.get('queryType') === 'COMMENT') throw new DOMException('Too slow', 'TimeoutError');
      return undefined;
    });
    expect((await call(lost, 'linkedin_get_post_statistics', { metrics: ['impressions', 'comments', 'reactions'] })).data).toEqual({
      statistics: { impressions: 10 },
      missing: [
        { metrics: ['comments'], reason: 'LinkedIn did not respond in time. Try again.' },
        { metrics: ['reactions'], reason: 'Could not reach LinkedIn (ENOTFOUND). Check the internet connection and try again.' },
      ],
    });
    for (const [answer, text] of [[() => Response.json({ message: 'Revoked' }, { status: 401 }), /^LinkedIn rejected the access token/], [() => { throw new Error('A bug'); }, /^Unexpected error: A bug$/]] as const) {
      const h = await harness({ scopes: STATISTICS_SCOPES, mode: 'remote' });
      h.linkedin.on('/rest/memberCreatorPostAnalytics', ({ url }) => (url.searchParams.get('queryType') === 'REACTION' ? answer() : undefined));
      expect(await call(h, 'linkedin_get_post_statistics')).toMatchObject({ isError: true, text: expect.stringMatching(text) });
    }
  });

  it('refuses what LinkedIn has no statistics of before asking it', async () => {
    const h = await harness({ scopes: STATISTICS_SCOPES });
    const refusal = async (args: Record<string, unknown>) => (await call(h, 'linkedin_get_post_statistics', args)).text;
    expect(await refusal({ post: 'urn:li:activity:7' })).toBe(
      `LinkedIn has statistics only by a post's share or ugcPost URN, not by the activity URN that links copied from linkedin.com often contain (urn:li:activity:7). ${EMBED_HINT}`,
    );
    expect(await refusal({ post: 'urn:li:comment:(urn:li:activity:7,42)' })).toContain('LinkedIn has no statistics of comments.');
    expect(await refusal({ from: '2026-10-02', to: '2026-10-01' })).toBe('from (2026-10-02) is later than to (2026-10-01), so nothing can match. Swap the dates.');
    expect(await refusal({ post: 'urn:li:share:42', since: '2026-10-01' })).toContain('Unrecognized key: "since"');
    expect(await refusal({ metrics: ['likes'] })).toContain('Invalid option');
    expect(h.linkedin.requests).toEqual([]);
  });

  it('says whose posts have them when LinkedIn refuses one', async () => {
    const h = await harness({ scopes: STATISTICS_SCOPES });
    h.linkedin.refuse('/rest/memberCreatorPostAnalytics', 403, 'Not the author');
    expect((await call(h, 'linkedin_get_post_statistics', { post: 'urn:li:share:42' })).text).toBe(
      "LinkedIn didn't give the statistics of urn:li:share:42: Not the author. It has them only for the signed-in member's own posts, " +
        "not a Page's or someone else's: check whose post it is. Signing in again won't help with that.",
    );
    expect((await call(h, 'linkedin_get_post_statistics')).text).toMatch(/^LinkedIn denied permission for this action: Not the author\./);
    const failing = await harness({ scopes: STATISTICS_SCOPES });
    failing.linkedin.refuse('/rest/memberCreatorPostAnalytics', 400, 'Unsupported query type');
    expect((await call(failing, 'linkedin_get_post_statistics', { post: 'urn:li:share:42' })).text).toBe('LinkedIn rejected the request (HTTP 400): Unsupported query type.');
  });

  describe('of videos', () => {
    const [post, url] = ['urn:li:share:42', 'https://www.linkedin.com/feed/update/urn:li:share:42/'];
    const metrics = ['videoPlays', 'videoViewers', 'videoSecondsWatched'];
    const withVideo = async (scopes = STATISTICS_SCOPES) => {
      const h = await harness({ scopes });
      h.linkedin.videoPosts.add(post).add('urn:li:ugcPost:43');
      return h;
    };
    const ask = (h: Harness, args: object) => call(h, 'linkedin_get_post_statistics', { metrics, ...args });

    it('says how often one was played, by how many, and for how long', async () => {
      const h = await withVideo();
      expect((await ask(h, { post, metrics: ['impressions', ...metrics] })).data).toEqual({
        postUrn: post,
        url,
        statistics: { impressions: 10, videoPlays: 10, videoViewers: 12, videoSecondsWatched: 90 },
      });
      expect(linksOf(h).sort()).toEqual([
        ...['VIDEO_PLAY', 'VIDEO_VIEWER', 'VIDEO_WATCH_TIME'].map((metric) => `?q=entity&entity=(share:${post})&queryType=${metric}&aggregation=TOTAL`),
        `?q=entity&entity=(share:${post})&queryType=IMPRESSION&aggregation=TOTAL`,
      ].sort());
      expect(h.linkedin.find('GET', '/rest/memberCreatorVideoAnalytics')).toHaveLength(3);
    });

    it('counts plays by day, and says what is only counted in all', async () => {
      const h = await withVideo();
      const period = { from: '2024-05-04', to: '2024-05-05' };
      const missing = [{ metrics: ['videoViewers', 'videoSecondsWatched'], reason: 'LinkedIn counts this only in all. Leave out from, to and daily.' }];
      expect((await ask(h, { post, ...period, daily: true })).data).toEqual({
        postUrn: post,
        url,
        ...period,
        statistics: { videoPlays: 20 },
        days: [{ date: '2024-05-04', videoPlays: 10 }, { date: '2024-05-05', videoPlays: 10 }],
        missing,
      });
      expect((await ask(h, { post, to: '2024-05-05' })).data).toMatchObject({ statistics: { videoPlays: 10 }, missing });
      expect(linksOf(h)).toEqual([
        `?q=entity&entity=(share:${post})&queryType=VIDEO_PLAY&aggregation=DAILY&dateRange=(start:(day:4,month:5,year:2024),end:(day:6,month:5,year:2024))`,
        `?q=entity&entity=(share:${post})&queryType=VIDEO_PLAY&aggregation=TOTAL&dateRange=(end:(day:6,month:5,year:2024))`,
      ]);
      expect((await ask(h, { post, from: '2024-05-04', metrics: metrics.slice(1) })).text).toBe('videoViewers, videoSecondsWatched: LinkedIn counts this only in all. Leave out from, to and daily.');
    });

    it('compares those of several posts, and says which have none, without asking twice', async () => {
      const h = await withVideo();
      const none = 'urn:li:share:7';
      const { data } = await ask(h, { posts: [post, 'urn:li:ugcPost:43', none], metrics: ['impressions', 'videoPlays'] });
      const missing = [{ metrics: ['videoPlays'], reason: `${none} has no video, so there is nothing to count.` }];
      expect(data!.posts.map(({ statistics, missing }: Record<string, unknown>) => [statistics, missing])).toEqual([
        [{ impressions: 10, videoPlays: 10 }, undefined], [{ impressions: 10, videoPlays: 10 }, undefined], [{ impressions: 10 }, missing],
      ]);
      h.linkedin.requests.length = 0;
      // LinkedIn answers that with a 500, after which other requests are sent again.
      expect((await ask(h, { post: none })).text).toBe(`${none} has no video, so there is nothing to count.`);
      expect(h.linkedin.requests).toHaveLength(3);
    });

    it("has them only for single posts of the user's own", async () => {
      const h = await withVideo([...STATISTICS_SCOPES, 'rw_organization_admin']);
      const single = 'LinkedIn counts this only for single posts. Pass the one with the video as post, or several as posts.';
      expect((await ask(h, {})).text).toBe(`${metrics.join(', ')}: ${single}`);
      expect((await ask(h, { metrics: ['videoPlays', 'reactions'] })).data).toEqual({ statistics: { reactions: 8 }, missing: [{ metrics: ['videoPlays'], reason: single }] });
      h.linkedin.requests.length = 0;
      h.linkedin.pageRoles = [['5', 'ADMINISTRATOR']];
      const own = 'The numbers of the videos of a Page need "Read my LinkedIn Pages" (LINKEDIN_READ_PAGES) turned on for this connector.';
      expect((await ask(h, { organization: '5', post })).text).toBe(`${metrics.join(', ')}: ${own}`);
      expect((await ask(h, { organization: '5', posts: [post, 'urn:li:share:7'] })).text).toBe(`${metrics.join(', ')}: ${own}`);
      expect(h.linkedin.requests).toEqual([]);
      expect((await ask(h, { organization: '5', metrics: ['clicks', 'videoPlays', 'saves'] })).data).toEqual({
        organization: 'urn:li:organization:5',
        statistics: { clicks: 9 },
        missing: [{ metrics: ['videoPlays'], reason: own }, { metrics: ['saves'], reason: "LinkedIn doesn't count this for a Page's posts." }],
      });
    });
  });

  describe("of the videos of a Page's posts", () => {
    const scopes = [...DEFAULT_SCOPES, 'rw_organization_admin', 'r_organization_social'];
    const metrics = ['videoPlays', 'videoViewers', 'videoSecondsWatched'];
    const [video, text] = ['urn:li:ugcPost:7', 'urn:li:share:8'];
    const admin = async () => {
      const h = await harness({ scopes });
      h.linkedin.pageRoles = [['5', 'ADMINISTRATOR']];
      h.linkedin.pageVideos[video!] = { VIDEO_VIEW: 40, VIEWER: 30, TIME_WATCHED_FOR_VIDEO_VIEWS: 90_400 };
      return h;
    };
    const ask = (h: Harness, args: object) => call(h, 'linkedin_get_post_statistics', { organization: '5', ...args });
    const asked = (h: Harness) => h.linkedin.requests.map(({ url }) => decodeURIComponent(url.pathname + url.search));
    const none = 'LinkedIn has no numbers for this: the post has no video, or nobody has played it in the past six months.';
    const noVideo = 'This post has no video: LinkedIn gives the posts of a Page that have one a ugcPost URN.';

    it('gives them with those of the post itself, or alone, each with a request', async () => {
      const h = await admin();
      expect((await ask(h, { post: video, metrics: [...metrics, 'reactions'] })).data).toEqual({
        postUrn: video,
        url: `https://www.linkedin.com/feed/update/${video}/`,
        organization: 'urn:li:organization:5',
        statistics: { videoPlays: 40, videoViewers: 30, videoSecondsWatched: 90, reactions: 5 },
      });
      const request = (type: string) => `/rest/videoAnalytics?q=entity&entity=${video}&type=${type}&aggregation=ALL`;
      expect(asked(h)).toEqual([...['VIDEO_VIEW', 'VIEWER', 'TIME_WATCHED_FOR_VIDEO_VIEWS'].map(request), `/rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=urn:li:organization:5&ugcPosts=List(${video})`]);
      // Alone, they take no request for the others.
      const alone = await admin();
      expect((await ask(alone, { post: video, metrics: ['videoPlays'] })).data!.statistics).toEqual({ videoPlays: 40 });
      expect(asked(alone)).toEqual([request('VIDEO_VIEW')]);
      // They are kept for an hour.
      expect((await ask(h, { post: video, metrics })).data).toMatchObject({ statistics: { videoPlays: 40, videoViewers: 30, videoSecondsWatched: 90 }, countedAt: expect.any(String) });
      expect(h.linkedin.requests).toHaveLength(4);
    });

    it('says when there are none, or can be none', async () => {
      const h = await admin();
      expect((await ask(h, { post: 'urn:li:ugcPost:9', metrics })).data).toMatchObject({ statistics: {}, missing: [{ metrics, reason: none }] });
      h.linkedin.requests.length = 0;
      expect((await ask(h, { post: text, metrics })).text).toBe(`${metrics.join(', ')}: ${noVideo}`);
      const own = await harness({ scopes: [...scopes, 'r_member_postAnalytics'] });
      expect((await ask(own, { post: text, metrics: ['videoPlays', 'saves'] })).text).toBe(`videoPlays: ${noVideo} saves: LinkedIn doesn't count this for a Page's posts.`);
      expect((await ask(h, { metrics })).text).toBe(`${metrics.join(', ')}: LinkedIn counts this only for single posts. Pass the one with the video as post, or several as posts.`);
      expect(h.linkedin.requests).toEqual([]);
    });

    it('compares posts by them, also with some that have no video', async () => {
      const h = await admin();
      const posts = (await ask(h, { posts: [video, text, 'urn:li:ugcPost:9'], metrics: ['videoPlays', 'clicks'] })).data!.posts;
      expect(posts.map(({ statistics, missing }: any) => [statistics, missing])).toEqual([
        [{ videoPlays: 40, clicks: 9 }, undefined],
        [{ clicks: 9 }, [{ metrics: ['videoPlays'], reason: noVideo }]],
        [{ clicks: 9 }, [{ metrics: ['videoPlays'], reason: none }]],
      ]);
      h.linkedin.requests.length = 0;
      const plays = (await ask(h, { posts: [text, video], metrics: ['videoPlays'], refresh: true })).data!.posts;
      expect(plays.map(({ statistics }: any) => statistics)).toEqual([{}, { videoPlays: 40 }]);
      expect(h.linkedin.requests).toHaveLength(1);
      expect((await ask(h, { posts: [text, 'urn:li:share:10'], metrics: ['videoPlays'] })).text).toBe(`videoPlays: ${noVideo}`);
    });

    it('gives what it can when LinkedIn refuses some, and says why there is nothing when it refuses all', async () => {
      const h = await admin();
      h.linkedin.on('/rest/videoAnalytics', ({ url }) => (url.searchParams.get('type') === 'VIEWER' ? Response.json({ message: 'Not now' }, { status: 400 }) : undefined));
      expect((await ask(h, { post: video, metrics })).data).toMatchObject({
        statistics: { videoPlays: 40, videoSecondsWatched: 90 },
        missing: [{ metrics: ['videoViewers'], reason: expect.stringContaining('Not now') }],
      });
      expect(await ask(h, { post: video, metrics: ['videoViewers'] })).toMatchObject({ isError: true, text: expect.stringContaining('Not now') });
      expect(await ask(h, { posts: [video, 'urn:li:ugcPost:9'], metrics: ['videoViewers'] })).toMatchObject({ isError: true, text: expect.stringContaining('Not now') });

      expect((await ask(h, { post: video, metrics: ['videoViewers', 'clicks'] })).data).toMatchObject({ statistics: { clicks: 9 }, missing: [{ metrics: ['videoViewers'] }] });
      // Nor do the other numbers of the post take those of its video with them.
      h.linkedin.refuse('/rest/organizationalEntityShareStatistics', 400, 'Bad parameter');
      const { data } = await ask(h, { post: video, metrics: ['videoPlays', 'clicks', 'reactions'], refresh: true });
      expect(data).toMatchObject({ statistics: { videoPlays: 40 } });
      expect(data!.missing).toEqual([{
        metrics: ['clicks', 'reactions'],
        reason: `LinkedIn didn't give the statistics of ${video}: Bad parameter. It may have none of a Page's single posts whose URN is a ugcPost. Leave out post to get those of all the Page's posts.`,
      }]);
      expect(await ask(h, { post: video, metrics: ['videoViewers', 'clicks'], refresh: true })).toMatchObject({ isError: true, text: expect.stringContaining('Bad parameter') });
      expect(await ask(h, { post: video, metrics: ['clicks'], refresh: true })).toMatchObject({ isError: true, text: expect.stringContaining('Bad parameter') });
      // Once the day's requests are used up, no more are made.
      h.linkedin.reset();
      h.linkedin.refuse('/rest/videoAnalytics', 429, 'Too many');
      h.linkedin.requests.length = 0;
      expect((await ask(h, { posts: Array.from({ length: 12 }, (_, index) => `urn:li:ugcPost:${index + 20}`), metrics: ['videoPlays'] })).text).toContain("LinkedIn's rate limit was reached");
      expect(h.linkedin.requests).toHaveLength(1);
      h.linkedin.reset();
      h.linkedin.validTokens.clear();
      expect((await ask(h, { post: video, metrics })).text).toContain('LinkedIn rejected the access token');
    });

    it('has the user sign in again when the sign-in predates reading Pages', async () => {
      const h = await admin();
      h.auth.scopes = [...DEFAULT_SCOPES, 'rw_organization_admin'];
      expect((await ask(h, { post: video, metrics })).text).toMatch(/^Your LinkedIn sign-in predates turning on "Read my LinkedIn Pages"/);
      expect((await ask(h, { post: video })).isError).toBe(false);
      expect((await ask(h, { post: video, metrics: ['clicks', 'videoPlays'] })).isError).toBe(true);
    });

    it('is offered with both settings only', async () => {
      const offered = async (scopes: string[]) => {
        const { description, inputSchema } = (await offeredTools(await harness({ scopes }))).linkedin_get_post_statistics!;
        const { items, description: defaults } = (inputSchema.properties as any).metrics;
        return { description: description!, metrics: items.enum as string[], defaults: defaults as string };
      };
      const both = await offered(scopes);
      expect(both.metrics).toEqual(['impressions', 'membersReached', 'reactions', 'comments', 'reposts', 'clicks', ...metrics]);
      expect(both.defaults).toBe('What to count. Defaults to impressions, membersReached, reactions, comments, reposts, and clicks for a Page; those of videos only for single posts.');
      expect(both.description).toMatch(/a single post's only in all\. The number of plays, viewers and seconds watched of a video takes a request each\.$/);
      const all = await offered([...scopes, 'r_member_postAnalytics']);
      expect(all.defaults).toMatch(/Those of videos are of single posts\.$/);
      expect((await offered([...DEFAULT_SCOPES, 'rw_organization_admin'])).metrics).not.toContain('videoPlays');
    });
  });

  it('is offered, and spoken of, only when it is turned on, and signs in again when the sign-in predates that', async () => {
    const off = await harness();
    expect(await offeredTools(off)).not.toHaveProperty('linkedin_get_post_statistics');
    expect(off.client.getInstructions()).not.toContain('how the user\'s own posts did');
    const h = await harness({ scopes: STATISTICS_SCOPES });
    expect(h.client.getInstructions()).toContain("and edit or delete them. They also say how the user's own posts did.");
    h.auth.scopes = DEFAULT_SCOPES;
    expect((await call(h, 'linkedin_get_post_statistics')).text).toMatch(/^Your LinkedIn sign-in predates turning on "Post statistics" \(LINKEDIN_STATISTICS\), so LinkedIn doesn't allow this yet\./);
    expect(h.linkedin.requests).toEqual([]);
  });

  it('says where the URN of a post comes from', async () => {
    const described = async (h: Harness) => JSON.stringify((await offeredTools(h)).linkedin_get_post_statistics!.inputSchema);
    expect(await described(await harness({ scopes: STATISTICS_SCOPES, history: await newHistory() }))).toContain('which linkedin_list_posts has');
    expect(await described(await harness({ scopes: STATISTICS_SCOPES, mode: 'remote' }))).toContain('as linkedin_create_post returned it');
  });
});

describe('comparing posts', () => {
  const urns = ['urn:li:share:1', 'urn:li:ugcPost:2', 'urn:li:share:3'];
  const compare = (h: Harness, args: object = {}) => call(h, 'linkedin_get_post_statistics', { posts: urns, ...args });
  const found = (postUrn: string, statistics: object, missing?: object[]) => ({ postUrn, url: `https://www.linkedin.com/feed/update/${postUrn}/`, statistics, ...(missing && { missing }) });
  const asked = (h: Harness) => h.linkedin.requests.map(({ url }) => `${url.searchParams.get('entity') ?? decodeURIComponent(url.search)} ${url.searchParams.get('queryType') ?? ''}`.trim());

  it("gives the numbers of each of the user's posts, of only the few that tell most by default", async () => {
    const h = await harness({ scopes: STATISTICS_SCOPES });
    const counts = { impressions: 10, reactions: 8, comments: 7 };
    expect((await compare(h, { posts: [...urns, `https://www.linkedin.com/feed/update/${urns[0]}/`] })).data).toEqual({ posts: urns.map((urn) => found(urn, counts)) });
    expect(asked(h).sort()).toEqual(['share', 'ugc', 'share'].flatMap((kind, index) => ['COMMENT', 'IMPRESSION', 'REACTION'].map((metric) => `(${kind}:${urns[index]}) ${metric}`)).sort());
    const period = { from: '2026-10-01', to: '2026-10-31' };
    expect((await compare(h, { ...period, metrics: ['saves'] })).data).toEqual({ ...period, posts: urns.map((urn) => found(urn, { saves: 9 })) });
    expect(h.linkedin.requests.at(-1)!.url.searchParams.get('dateRange')).toBe('(start:(day:1,month:10,year:2026),end:(day:1,month:11,year:2026))');
  });

  it('asks again only for what is new, for an hour, or for everything when told to', async () => {
    const clock = new FakeClock();
    clock.time = Date.parse('2026-12-30T12:00:00Z');
    const h = await harness({ scopes: STATISTICS_SCOPES, clock });
    const metrics = ['impressions'];
    expect((await compare(h, { metrics })).data!.countedAt).toBeUndefined();
    clock.time += 20 * 60_000;
    const { data } = await compare(h, { metrics: ['impressions', 'reactions'] });
    expect(data).toMatchObject({ posts: urns.map((urn) => found(urn, { impressions: 10, reactions: 8 })), countedAt: '2026-12-30T12:00:00.000Z' });
    expect(h.linkedin.requests).toHaveLength(6);
    // Also by itself, and only for the same period.
    expect((await call(h, 'linkedin_get_post_statistics', { post: urns[0], metrics })).data!.countedAt).toBe('2026-12-30T12:00:00.000Z');
    expect((await call(h, 'linkedin_get_post_statistics', { post: urns[0], metrics, from: '2026-12-01' })).data!.countedAt).toBeUndefined();
    expect(h.linkedin.requests).toHaveLength(7);
    expect((await compare(h, { metrics, refresh: true })).data!.countedAt).toBeUndefined();
    expect(h.linkedin.requests).toHaveLength(10);
    clock.time += 60 * 60_000 - 1;
    await compare(h, { metrics });
    expect(h.linkedin.requests).toHaveLength(10);
    clock.time += 1;
    await compare(h, { metrics });
    expect(h.linkedin.requests).toHaveLength(13);
  });

  it('gives nobody the numbers of another account', async () => {
    const h = await harness({ scopes: STATISTICS_SCOPES });
    const ask = async () => (await call(h, 'linkedin_get_post_statistics', { metrics: ['reactions'] })).data!.countedAt;
    expect(await ask()).toBeUndefined();
    expect(await ask()).toBeDefined();
    h.auth.member = { id: 'grace', name: 'Grace Hopper' };
    expect(await ask()).toBeUndefined();
    h.auth.member = ADA;
    expect(await ask()).toBeUndefined();
    expect(h.linkedin.requests).toHaveLength(3);
  });

  it('gives the others when LinkedIn refuses one, and fails when it refuses all', async () => {
    const h = await harness({ scopes: STATISTICS_SCOPES });
    let refused = [urns[1]!];
    h.linkedin.on('/rest/memberCreatorPostAnalytics', ({ url }) => (refused.some((urn) => url.searchParams.get('entity')!.includes(urn)) ? Response.json({ message: 'Not yours' }, { status: 403 }) : undefined));
    const metrics = ['impressions', 'reactions'];
    const reason = (urn: string) => `LinkedIn didn't give the statistics of ${urn}: Not yours. It has them only for the signed-in member's own posts, not a Page's or someone else's: check whose post it is. Signing in again won't help with that.`;
    const counts = { impressions: 10, reactions: 8 };
    expect((await compare(h, { metrics })).data!.posts).toEqual([found(urns[0]!, counts), found(urns[1]!, {}, [{ metrics, reason: reason(urns[1]!) }]), found(urns[2]!, counts)]);
    refused = urns;
    expect((await compare(h, { metrics, refresh: true })).text).toBe(reason(urns[0]!));
  });

  it('stops asking once the limit of the day is reached', async () => {
    const h = await harness({ scopes: STATISTICS_SCOPES });
    h.linkedin.on('/rest/memberCreatorPostAnalytics', () => (h.linkedin.requests.length > 1 ? Response.json({ message: 'Slow down' }, { status: 429 }) : undefined));
    const { data } = await compare(h, { posts: Array.from({ length: 20 }, (_, n) => `urn:li:share:${n + 1}`), metrics: ['impressions'] });
    expect(data!.posts).toHaveLength(20);
    expect(data!.posts[0]).toEqual(found('urn:li:share:1', { impressions: 10 }));
    expect(data!.posts[19]).toEqual(found('urn:li:share:20', {}, [{ metrics: ['impressions'], reason: expect.stringMatching(/^LinkedIn's rate limit was reached/) }]));
    expect(h.linkedin.requests.length).toBeLessThan(5);
  });

  it('takes one request for each kind of post of a Page', async () => {
    const h = await harness({ scopes: LIST_PAGES_SCOPES });
    h.linkedin.pageRoles = [['5', 'ADMINISTRATOR']];
    h.linkedin.unseenPosts.add(urns[2]!);
    const metrics = ['impressions', 'clicks', 'saves'];
    const missing = [{ metrics: ['saves'], reason: "LinkedIn doesn't count this for a Page's posts." }];
    const args = { organization: '5', metrics: metrics.slice(0, 2) };
    const counts = { impressions: 80, clicks: 9 };
    expect((await compare(h, args)).data).toEqual({
      organization: 'urn:li:organization:5',
      posts: [found(urns[0]!, counts), found(urns[1]!, counts), found(urns[2]!, { impressions: 0, clicks: 0 })],
    });
    const which = '?q=organizationalEntity&organizationalEntity=urn:li:organization:5';
    expect(asked(h)).toEqual([`${which}&shares=List(${urns[0]},${urns[2]})`, `${which}&ugcPosts=List(${urns[1]})`]);
    // LinkedIn is said to refuse one of the kinds.
    h.linkedin.on('/rest/organizationalEntityShareStatistics', ({ url }) => (url.searchParams.has('ugcPosts') ? Response.json({ message: 'Bad parameter' }, { status: 400 }) : undefined));
    const partly = await compare(h, { ...args, refresh: true });
    expect(partly.data!.posts.map(({ missing }: { missing?: object }) => missing)).toEqual([undefined, [{ metrics: ['impressions', 'clicks'], reason: expect.stringContaining('Bad parameter') }], undefined]);
    expect((await compare(h, { ...args, posts: ['urn:li:ugcPost:2', 'urn:li:ugcPost:4'], refresh: true })).text).toMatch(/^LinkedIn didn't give the statistics of urn:li:ugcPost:2: Bad parameter\./);
    const both = await harness({ scopes: [...LIST_PAGES_SCOPES, 'r_member_postAnalytics'] });
    both.linkedin.pageRoles = [['5', 'ADMINISTRATOR']];
    expect((await compare(both, { organization: '5', metrics })).data!.posts[0]).toEqual(found(urns[0]!, counts, missing));
  });

  it('says what cannot be compared, before it asks LinkedIn', async () => {
    const h = await harness({ scopes: [...STATISTICS_SCOPES, 'rw_organization_admin'] });
    expect((await compare(h, { post: urns[0] })).text).toBe('Pass either post or posts, not both.');
    expect((await compare(h, { posts: [urns[0], urns[0]] })).text).toBe('These are all the same post, urn:li:share:1. Pass it as post, or others to compare it with.');
    expect((await compare(h, { daily: true, from: '2026-10-01', to: '2026-10-02' })).text).toBe('Posts are compared by their sums. Leave out daily, or ask for the days of one post at a time.');
    expect((await compare(h, { organization: '5', from: '2026-10-01' })).text).toBe("LinkedIn counts a single post of a Page only in all. Leave out from, to and daily, or leave out posts for all of the Page's posts.");
    expect((await compare(h, { posts: [urns[0], 'urn:li:activity:5'] })).text).toMatch(/^LinkedIn has statistics only by a post's share or ugcPost URN/);
    expect(h.linkedin.requests).toEqual([]);
  });
});

describe("statistics of a Page's posts", () => {
  const PAGE_STATISTICS_SCOPES = [...STATISTICS_SCOPES, 'rw_organization_admin'];
  const organization = 'urn:li:organization:5';
  const admin = async (scopes = PAGE_STATISTICS_SCOPES) => {
    const h = await harness({ scopes });
    h.linkedin.pageRoles = [['5', 'ADMINISTRATOR'], ['6', 'CONTENT_ADMINISTRATOR']];
    return h;
  };
  const statistics = async (h: Harness, args: object) => call(h, 'linkedin_get_post_statistics', { organization: 'https://www.linkedin.com/company/5/admin/', ...args });
  const LAST_YEAR = { impressions: 80, membersReached: 60, reactions: 5, comments: 2, reposts: 1, clicks: 9 };

  it('says how they all did, or one of them, in a single request', async () => {
    const h = await admin();
    expect((await statistics(h, {})).data).toEqual({ organization, statistics: LAST_YEAR });
    const { membersReached: _reached, ...ofPost } = LAST_YEAR;
    expect((await statistics(h, { post: 'urn:li:share:42' })).data).toEqual({
      postUrn: 'urn:li:share:42',
      url: 'https://www.linkedin.com/feed/update/urn:li:share:42/',
      organization,
      statistics: ofPost,
    });
    // All numbers come in one answer, so a second question about the same posts takes no request.
    expect((await statistics(h, { metrics: ['clicks', 'reactions', 'clicks'] })).data).toEqual({ organization, statistics: { reactions: 5, clicks: 9 }, countedAt: expect.any(String) });
    expect(h.linkedin.requests).toHaveLength(2);
    // LinkedIn leaves out a post that nobody has seen.
    h.linkedin.unseenPosts.add('urn:li:share:43');
    expect((await statistics(h, { post: 'urn:li:share:43' })).data!.statistics).toEqual({ impressions: 0, membersReached: 0, reactions: 0, comments: 0, reposts: 0, clicks: 0 });
    h.linkedin.on('/rest/organizationalEntityShareStatistics', () => Response.json({ elements: [] }));
    expect((await statistics(h, { refresh: true })).data).toEqual({ organization, statistics: {} });
  });

  it('adds up the days of a period, except for the members reached, who would count more than once', async () => {
    const h = await admin();
    const period = { from: '2026-10-31', to: '2026-11-01' };
    const sums = { impressions: 160, reactions: 10, comments: 4, reposts: 2, clicks: 18 };
    expect((await statistics(h, period)).data).toEqual({
      organization,
      ...period,
      statistics: sums,
      missing: [
        {
          metrics: ['membersReached'],
          reason:
            "LinkedIn counts the members reached in a period only by day, and adding the days up would count people more than once. daily has each day's, and without from and to it is counted for the past 12 months.",
        },
      ],
    });
    expect((await statistics(h, { ...period, daily: true, refresh: true })).data).toEqual({
      organization,
      ...period,
      statistics: sums,
      days: [{ date: '2026-10-31', ...LAST_YEAR }, { date: '2026-11-01', ...LAST_YEAR }],
    });
    const [start, end] = [Date.UTC(2026, 9, 31), Date.UTC(2026, 10, 2)];
    expect(h.linkedin.requests.map(({ url }) => url.searchParams.get('timeIntervals'))).toEqual(Array(2).fill(`(timeRange:(start:${start},end:${end}),timeGranularityType:DAY)`));
    h.linkedin.on('/rest/organizationalEntityShareStatistics', () => Response.json({ elements: [] }));
    expect((await statistics(h, { to: '2026-11-01', metrics: ['clicks'] })).data).toEqual({ organization, to: '2026-11-01', statistics: {} });
    expect(h.linkedin.requests.at(-1)!.url.searchParams.get('timeIntervals')).toBe(`(timeRange:(end:${end}),timeGranularityType:DAY)`);
  });

  it("refuses what LinkedIn doesn't count for them, or for the user's own, before asking it", async () => {
    const h = await admin();
    const oneOnly = "LinkedIn counts a single post of a Page only in all. Leave out from, to and daily, or leave out post for all of the Page's posts.";
    for (const args of [{ from: '2026-10-01' }, { to: '2026-10-01' }, { from: '2026-10-01', to: '2026-10-01', daily: true }]) {
      expect((await statistics(h, { post: 'urn:li:share:42', ...args })).text).toBe(oneOnly);
    }
    expect((await statistics(h, { organization: 'acme' })).text).toBe(
      '"acme" is not a LinkedIn organization ID. Find the Page by its name with linkedin_list_pages, and pass the organization that gives.',
    );
    expect((await statistics(h, { metrics: ['saves', 'linkClicks'] })).text).toBe("saves, linkClicks: LinkedIn doesn't count this for a Page's posts.");
    expect((await statistics(h, { organization: ' ', metrics: ['clicks'] })).text).toBe("clicks: LinkedIn counts this only for a Page's posts. linkClicks has the clicks on links in the user's own.");
    expect(h.linkedin.requests).toEqual([]);
    expect((await statistics(h, { metrics: ['saves', 'clicks'] })).data).toEqual({
      organization,
      statistics: { clicks: 9 },
      missing: [{ metrics: ['saves'], reason: "LinkedIn doesn't count this for a Page's posts." }],
    });
  });

  it('says who gets them when LinkedIn refuses', async () => {
    const h = await admin();
    const role = "Only a Page's super admins get them: check your role on the Page https://www.linkedin.com/company/6/, and that it is the right one";
    expect((await statistics(h, { organization: '6' })).text).toBe(
      `LinkedIn didn't give the statistics of the Page https://www.linkedin.com/company/6/: Not an administrator. ${role}. Signing in again won't help with that.`,
    );
    expect((await statistics(h, { organization: '6', post: 'urn:li:share:42' })).text).toBe(
      `LinkedIn didn't give the statistics of urn:li:share:42: Not an administrator. ${role}, which published this post. Signing in again won't help with that.`,
    );
    h.linkedin.refuse('/rest/organizationalEntityShareStatistics', 400, 'Bad parameter');
    expect((await statistics(h, { post: 'urn:li:ugcPost:42' })).text).toBe(
      "LinkedIn didn't give the statistics of urn:li:ugcPost:42: Bad parameter. It may have none of a Page's single posts whose URN is a ugcPost. Leave out post to get those of all the Page's posts.",
    );
    expect((await statistics(h, { post: 'urn:li:share:42' })).text).toBe('LinkedIn rejected the request (HTTP 400): Bad parameter.');
    expect((await statistics(h, {})).text).toBe('LinkedIn rejected the request (HTTP 400): Bad parameter.');
    h.linkedin.reset();
    h.linkedin.refuse('/rest/organizationalEntityShareStatistics', 422, 'Bad URN');
    expect((await statistics(h, { post: 'urn:li:ugcPost:42' })).text).toBe('LinkedIn rejected the request (HTTP 422): Bad URN.');
    h.linkedin.refuse('/rest/memberCreatorPostAnalytics', 403, 'Not the author');
    expect((await statistics(h, { organization: undefined, post: 'urn:li:share:42' })).text).toBe(
      "LinkedIn didn't give the statistics of urn:li:share:42: Not the author. It has them only for the signed-in member's own posts, " +
        "or with the Page as organization for a Page's: check whose post it is. Signing in again won't help with that.",
    );
  });

  it('is offered with the setting that lists Pages, whether or not the own posts have statistics', async () => {
    const tool = async (h: Harness) => {
      const { description, inputSchema } = (await offeredTools(h)).linkedin_get_post_statistics!;
      const { metrics, organization } = inputSchema.properties as Record<string, any>;
      return { description, organization: organization?.description as string | undefined, metrics: metrics.items.enum as string[], defaults: metrics.description as string };
    };
    const PAGE_DETAILS = " For a Page, one request gets them all, LinkedIn counts the past 12 months only, and a single post's only in all.";
    const both = await admin();
    expect(await tool(both)).toEqual({
      description: expect.stringMatching(new RegExp(`those of Pages they are super admin of\\. .*the metrics that matter\\. To compare posts, pass them all as posts\\.${PAGE_DETAILS}$`)),
      organization:
        "The posts of this LinkedIn Page instead of the user's own: its organization ID, urn:li:organization:<ID> or the address of its admin view, which linkedin_list_pages finds. The user must be its super admin.",
      metrics: ['impressions', 'membersReached', 'reactions', 'comments', 'reposts', 'saves', 'sends', 'linkClicks', 'premiumButtonClicks', 'followersGained', 'profileViews', 'videoPlays', 'videoViewers', 'videoSecondsWatched', 'clicks'],
      defaults: 'What to count. Defaults to impressions, membersReached, reactions, comments, reposts, and clicks for a Page; to compare the user\'s own posts, to impressions, reactions, comments. Those of videos are of single posts of the user\'s own.',
    });
    expect(both.client.getInstructions()).toContain("They also say how the user's own posts did, and those of LinkedIn Pages they are super admin of, and how many follow and visit those Pages.\n");

    const pages = await admin([...DEFAULT_SCOPES, 'rw_organization_admin']);
    expect(await tool(pages)).toMatchObject({
      description: `Says how the posts of a LinkedIn Page did that the signed-in member is super admin of, one, several to compare or all of them together: impressions, members reached, reactions, comments, reposts and clicks; in all, in a period or by day.${PAGE_DETAILS}`,
      organization: expect.stringMatching(/^The LinkedIn Page: its organization ID, /),
      metrics: Object.keys(LAST_YEAR),
    });
    expect(pages.client.getInstructions()).toContain('and edit or delete them. They also say how the posts of LinkedIn Pages the user is super admin of did, and how many follow and visit those Pages.\n');
    expect((await statistics(pages, {})).data!.statistics).toEqual(LAST_YEAR);
    expect((await call(pages, 'linkedin_get_post_statistics')).text).toBe(
      'Statistics of your own posts need "Post statistics" (LINKEDIN_STATISTICS) turned on for this connector (Community Management API). Pass "organization" for those of a Page.',
    );

    const own = await admin(STATISTICS_SCOPES);
    expect(await tool(own)).toMatchObject({
      description: expect.stringMatching(/^Says how one of .* LinkedIn has these only for the member's own posts, not a Page's or anyone else's\. Each metric .* the metrics that matter\. To compare posts, pass them all as posts\.$/),
      organization: undefined,
      metrics: ['impressions', 'membersReached', 'reactions', 'comments', 'reposts', 'saves', 'sends', 'linkClicks', 'premiumButtonClicks', 'followersGained', 'profileViews', 'videoPlays', 'videoViewers', 'videoSecondsWatched'],
      defaults: 'What to count. Defaults to impressions, membersReached, reactions, comments, reposts; to compare the user\'s own posts, to impressions, reactions, comments. Those of videos are of single posts of the user\'s own.',
    });
    expect((await statistics(own, {})).text).toContain("Statistics of a Page's posts need \"List my LinkedIn Pages\" (LINKEDIN_LIST_PAGES) turned on for this connector (Community Management API).");
    expect(own.linkedin.requests).toEqual([]);
  });

  it('signs in again when the sign-in predates turning it on', async () => {
    const h = await admin();
    h.auth.scopes = STATISTICS_SCOPES;
    expect((await statistics(h, {})).text).toMatch(/^Your LinkedIn sign-in predates turning on "List my LinkedIn Pages" \(LINKEDIN_LIST_PAGES\), so LinkedIn doesn't allow this yet\./);
  });
});

describe('linkedin_get_followers', () => {
  const followed = async () => {
    const clock = new FakeClock();
    clock.time = Date.parse('2026-12-30T01:00:00Z');
    const h = await harness({ scopes: PROFILE_STATISTICS_SCOPES, clock });
    Object.assign(h.linkedin, { ownFollowers: 1234, today: Date.parse('2026-12-30') });
    return { h, clock, followers: (args: Record<string, unknown> = {}) => call(h, 'linkedin_get_followers', args) };
  };
  const asked = (h: Harness) => h.linkedin.requests.map(({ url }) => decodeURIComponent(url.pathname + url.search));
  const COUNT = '/rest/memberFollowersCount?q=me';
  const between = (start: string, end?: string) => {
    const date = (name: string, [year, month, day]: number[]) => `${name}:(day:${day},month:${month},year:${year})`;
    const parts = (day: string) => day.split('-').map(Number);
    return `/rest/memberFollowersCount?q=dateRange&dateRange=(${[date('start', parts(start)), ...(end ? [date('end', parts(end))] : [])].join(',')})`;
  };

  it('says how many there are, and how many are new in a period or on each day of it', async () => {
    const { h, clock, followers } = await followed();
    const period = { from: '2026-10-31', to: '2026-11-02' };
    // The fake counts one more each day.
    expect((await followers(period)).data).toEqual({ followers: 1234, ...period, gained: 6 });
    expect(asked(h)).toEqual([COUNT, between('2026-10-31', '2026-11-03')]);
    expect((await followers({ ...period, daily: true })).data).toEqual({
      followers: 1234,
      ...period,
      gained: 6,
      days: [{ date: '2026-10-31', gained: 1 }, { date: '2026-11-01', gained: 2 }, { date: '2026-11-02', gained: 3 }],
      countedAt: '2026-12-30T01:00:00.000Z',
    });
    // The numbers are kept for an hour, how many there are also for another period.
    expect(h.linkedin.requests).toHaveLength(2);
    expect((await followers({ from: '2026-11-02', to: '2026-11-02' })).data).toMatchObject({ followers: 1234, gained: 1 });
    expect(asked(h).slice(2)).toEqual([between('2026-11-02', '2026-11-03')]);
    clock.time += 60 * 60 * 1000;
    expect((await followers(period)).data!.countedAt).toBeUndefined();
    expect(h.linkedin.requests).toHaveLength(5);
  });

  it('counts the past month unless it is told which days, and names LinkedIn none that are still to come', async () => {
    const { h, followers } = await followed();
    const counted = async (args: Record<string, unknown>) => {
      const { from, to } = (await followers(args)).data!;
      return [from, to, asked(h).at(-1)];
    };
    expect(await counted({})).toEqual(['2026-11-30', '2026-12-30', between('2026-11-30')]);
    expect(await counted({ from: '2026-12-01', to: '2027-01-31' })).toEqual(['2026-12-01', '2026-12-30', between('2026-12-01')]);
    expect(await counted({ from: '2026-12-30' })).toEqual(['2026-12-30', '2026-12-30', between('2026-12-30')]);
    expect(await counted({ to: '2026-12-29' })).toEqual(['2026-11-29', '2026-12-29', between('2026-11-29', '2026-12-30')]);
  });

  it('refuses periods that make no sense, or too many days, before asking', async () => {
    const { h, followers } = await followed();
    expect((await followers({ from: '2026-12-31' })).text).toBe('2026-12-31 is still to come. Pass an earlier day as from.');
    expect((await followers({ from: '2026-10-02', to: '2026-10-01' })).text).toBe('from (2026-10-02) is later than to (2026-10-01), so nothing can match. Swap the dates.');
    expect((await followers({ from: '2026-01-01', to: '2026-04-03' })).text).toBe('That is 93 days; one call counts the new followers of 92 at most. Make several, and add them up.');
    expect((await followers({ since: '2026-10-01' })).text).toContain('Unrecognized key: "since"');
    expect((await followers({ organization: '5' })).text).toContain('Unrecognized key: "organization"');
    expect(h.linkedin.requests).toEqual([]);
    expect((await followers({ from: '2026-01-01', to: '2026-04-02', daily: true })).data!.days).toHaveLength(92);
  });

  it('puts the days in order, also when LinkedIn gives them in parts, and leaves out what it does not say', async () => {
    const { h, clock, followers } = await followed();
    const element = (day: number | undefined, memberFollowersCount?: number) => ({ memberFollowersCount, dateRange: day === undefined ? undefined : { start: { year: 2026, month: 12, day } } });
    h.linkedin.on('/rest/memberFollowersCount', ({ url }) => {
      if (url.searchParams.get('q') === 'me') return Response.json({ elements: [] });
      if (url.searchParams.get('start') === '3') return Response.json({ elements: [element(2, -1)], paging: { links: [] } });
      return Response.json({ elements: [element(4, 5), element(3), element(undefined, 9)], paging: { links: [{ rel: 'next', href: '/rest/memberFollowersCount' }] } });
    });
    // More may have left than come.
    expect((await followers({ from: '2026-12-01', to: '2026-12-05', daily: true })).data).toEqual({ from: '2026-12-01', to: '2026-12-05', gained: 4, days: [{ date: '2026-12-02', gained: -1 }, { date: '2026-12-04', gained: 5 }] });
    expect(asked(h)).toEqual(expect.arrayContaining([between('2026-12-01', '2026-12-06'), `${between('2026-12-01', '2026-12-06')}&start=3`]));
    expect(h.linkedin.requests).toHaveLength(3);
    h.linkedin.reset();
    clock.time += 60 * 60 * 1000;
    h.linkedin.on('/rest/memberFollowersCount', () => Response.json({}));
    expect((await followers({ from: '2026-12-02', daily: true })).data).toEqual({ from: '2026-12-02', to: '2026-12-30', gained: 0, days: [] });
  });

  it('is offered, and spoken of, only with its own setting, and signs in again when the sign-in predates that', async () => {
    const off = await harness({ scopes: [...STATISTICS_SCOPES, ...LIST_PAGES_SCOPES] });
    expect(await offeredTools(off)).not.toHaveProperty('linkedin_get_followers');
    expect(off.client.getInstructions()).not.toContain('how many people follow the user');
    const { h, followers } = await followed();
    const { description, inputSchema, outputSchema } = (await offeredTools(h)).linkedin_get_followers!;
    expect(await offeredTools(h)).not.toHaveProperty('linkedin_get_page_followers');
    expect(description).toBe(
      "Says how many people follow the signed-in member's own profile, not a Page of theirs, and how many new followers it got in a period, or on each day of it. LinkedIn doesn't tell who they are.",
    );
    const told = ({ properties }: Record<string, unknown>) => Object.fromEntries(Object.entries(properties as Record<string, { description?: string }>).map(([name, field]) => [name, field.description]));
    expect(told(inputSchema)).toEqual({
      from: 'Count new followers from this date on (YYYY-MM-DD). Defaults to 30 days before the last one.',
      to: 'Count them up to this date, included (YYYY-MM-DD), 92 days at most. Defaults to today.',
      daily: 'Also give the numbers of each day, to show a trend.',
    });
    expect(told(outputSchema!)).toEqual({
      followers: 'How many follow them now.',
      from: undefined,
      to: undefined,
      gained: 'New followers in that period, as far as LinkedIn has counted: the last days may be missing.',
      days: 'With daily, those of each day. Days LinkedIn gave no number for are missing.',
      countedAt: 'When LinkedIn gave the oldest of these numbers, if that was earlier in the past hour.',
    });
    expect((outputSchema!.properties as Record<string, object>).days).toMatchObject({ items: { properties: { date: { type: 'string' }, gained: { type: 'number' } } } });
    expect(h.client.getInstructions()).toContain('and edit or delete them. They also say how many people follow the user, and how many of them are new.\n');
    h.linkedin.refuse('/rest/memberFollowersCount', 400, 'Bad range');
    expect((await followers()).text).toBe('LinkedIn rejected the request (HTTP 400): Bad range.');
    h.linkedin.requests.length = 0;
    h.auth.scopes = STATISTICS_SCOPES;
    expect((await followers()).text).toMatch(/^Your LinkedIn sign-in predates turning on "Profile statistics" \(LINKEDIN_PROFILE_STATISTICS\), so LinkedIn doesn't allow this yet\./);
    expect(h.linkedin.requests).toEqual([]);
  });
});

describe('linkedin_get_page_followers', () => {
  const organization = 'urn:li:organization:5';
  const admin = async () => {
    const clock = new FakeClock();
    clock.time = Date.parse('2026-12-30T01:00:00Z');
    const h = await harness({ scopes: LIST_PAGES_SCOPES, clock });
    h.linkedin.pageRoles = [['5', 'ADMINISTRATOR'], ['6', 'CONTENT_ADMINISTRATOR']];
    h.linkedin.followers = { 5: 1234 };
    return { h, clock, followers: (args: object = {}) => call(h, 'linkedin_get_page_followers', { organization: '5', ...args }) };
  };
  const between = (from: string, until: string) => `?q=organizationalEntity&organizationalEntity=${organization}&timeIntervals=(timeRange:(start:${Date.parse(from)},end:${Date.parse(until)}),timeGranularityType:DAY)`;

  it('says how many there are, and how many are new in a period or on each day of it', async () => {
    const { h, followers } = await admin();
    const period = { from: '2026-10-31', to: '2026-11-02' };
    // The fake counts one more each day, and two through ads.
    expect((await followers(period)).data).toEqual({ organization, followers: 1234, ...period, gained: { organic: 6, paid: 6 } });
    expect(h.linkedin.requests.map(({ url }) => decodeURIComponent(url.pathname + url.search)).sort()).toEqual([
      `/rest/networkSizes/${organization}?edgeType=COMPANY_FOLLOWED_BY_MEMBER`,
      `/rest/organizationalEntityFollowerStatistics${between('2026-10-31', '2026-11-03')}`,
    ]);
    expect((await followers({ ...period, daily: true })).data).toEqual({
      organization,
      followers: 1234,
      ...period,
      gained: { organic: 6, paid: 6 },
      days: [{ date: '2026-10-31', organic: 1, paid: 2 }, { date: '2026-11-01', organic: 2, paid: 2 }, { date: '2026-11-02', organic: 3, paid: 2 }],
      countedAt: '2026-12-30T01:00:00.000Z',
    });
    // The numbers are kept for an hour.
    expect(h.linkedin.requests).toHaveLength(2);
  });

  it('counts the days LinkedIn has, and says which those are', async () => {
    const { h, followers } = await admin();
    const counted = async (args: object) => {
      const { from, to } = (await followers(args)).data!;
      const asked = h.linkedin.find('GET', '/rest/organizationalEntityFollowerStatistics').at(-1)!;
      expect(decodeURIComponent(asked.url.search)).toBe(between(from, new Date(Date.parse(to) + 86_400_000).toISOString().slice(0, 10)));
      return [from, to];
    };
    expect(await counted({})).toEqual(['2026-11-28', '2026-12-28']);
    expect(await counted({ to: '2026-12-30' })).toEqual(['2026-11-28', '2026-12-28']);
    expect(await counted({ to: '2026-10-31' })).toEqual(['2026-10-01', '2026-10-31']);
    expect(await counted({ from: '2025-01-01' })).toEqual(['2025-12-30', '2026-12-28']);
    expect(await counted({ to: '2026-01-05' })).toEqual(['2025-12-30', '2026-01-05']);
    expect(await counted({ from: '2026-12-28' })).toEqual(['2026-12-28', '2026-12-28']);
  });

  it('refuses periods that LinkedIn has nothing of, or too many days, before asking it', async () => {
    const { h, followers } = await admin();
    expect((await followers({ from: '2026-12-29' })).text).toBe('LinkedIn has the new followers of a Page up to 2 days ago, 2026-12-28. Pass an earlier day as from.');
    expect((await followers({ to: '2025-12-29' })).text).toBe('LinkedIn has the new followers of a Page for the past 12 months, from 2025-12-30 on. Pass a later day as to.');
    expect((await followers({ from: '2026-10-02', to: '2026-10-01' })).text).toBe('from (2026-10-02) is later than to (2026-10-01), so nothing can match. Swap the dates.');
    expect((await followers({ from: '2026-01-01', to: '2026-04-03', daily: true })).text).toBe('That is 93 days; one call gives the numbers of 92 at most. Make several, or leave out daily for the sums.');
    expect((await followers({ organization: 'acme' })).text).toBe('"acme" is not a LinkedIn organization ID. Find the Page by its name with linkedin_list_pages, and pass the organization that gives.');
    expect((await followers({ since: '2026-10-01' })).text).toContain('Unrecognized key: "since"');
    expect(h.linkedin.requests).toEqual([]);
    expect((await followers({ from: '2026-01-01', to: '2026-04-02', daily: true })).data!.days).toHaveLength(92);
    expect((await followers({ from: '2026-01-01', to: '2026-04-03' })).data!.days).toBeUndefined();
  });

  it('puts the days in order, and takes a day without numbers for one without new followers', async () => {
    const { h, followers } = await admin();
    const element = (day: string, followerGains?: object) => ({ timeRange: { start: Date.parse(day) }, followerGains });
    h.linkedin.on('/rest/organizationalEntityFollowerStatistics', () =>
      Response.json({ elements: [element('2026-12-03', { organicFollowerGain: 4 }), element('2026-12-02'), element('2026-12-01', { paidFollowerGain: 5 }), { followerGains: { organicFollowerGain: 9 } }] }),
    );
    h.linkedin.on('/rest/networkSizes/', () => Response.json({}));
    const { data } = await followers({ daily: true });
    expect(data).toMatchObject({ gained: { organic: 4, paid: 5 }, days: [{ date: '2026-12-01', organic: 0, paid: 5 }, { date: '2026-12-03', organic: 4, paid: 0 }] });
    expect(data!.followers).toBeUndefined();
    h.linkedin.reset();
    h.linkedin.on('/rest/organizationalEntityFollowerStatistics', () => Response.json({}));
    expect((await followers({ to: '2026-12-20' })).data!.gained).toEqual({ organic: 0, paid: 0 });
  });

  it('says who gets them when LinkedIn refuses', async () => {
    const { h, followers } = await admin();
    expect((await followers({ organization: '6' })).text).toBe(
      "LinkedIn didn't give the followers of the Page https://www.linkedin.com/company/6/: Not an administrator. Only a Page's super admins get them: " +
        "check your role on the Page, and that it is the right one. Signing in again won't help with that.",
    );
    h.linkedin.refuse('/rest/networkSizes/', 400, 'Bad URN');
    expect((await followers()).text).toBe('LinkedIn rejected the request (HTTP 400): Bad URN.');
  });

  it('says what they have in common, by name, the largest groups first', async () => {
    const { h, followers } = await admin();
    const group = (field: string, id: string, organicFollowerCount: number) => ({ [field]: id, followerCounts: { organicFollowerCount, paidFollowerCount: 7 } });
    h.linkedin.audience = {
      followerCountsByIndustry: [group('industry', 'urn:li:industry:96', 5), group('industry', 'urn:li:industry:4', 33), group('industry', 'urn:li:industry:9999', 2)],
      followerCountsByFunction: [group('function', 'urn:li:function:22', 12)],
      followerCountsBySeniority: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((id) => group('seniority', `urn:li:seniority:${id}`, 100 - id)),
      followerCountsByGeoCountry: [group('geo', 'urn:li:geo:103644278', 60)],
      followerCountsByGeo: [group('geo', 'urn:li:geo:90009626', 84)],
      followerCountsByStaffCountRange: [group('staffCountRange', 'SIZE_1', 29), group('staffCountRange', 'SIZE_2_TO_10', 6), group('staffCountRange', 'SIZE_10001_OR_MORE', 3), { staffCountRange: 'SIZE_11_TO_50' }, { followerCounts: { organicFollowerCount: 1 } }],
    };
    Object.assign(h.linkedin.names, { industries: { 96: 'IT Services', 4: 'Software Development' }, functions: { 22: 'Quality Assurance', 23: 'Real Estate' }, geo: { 103644278: 'United States', 90009626: 'London Area' } });
    const by = async (...audience: string[]) => (await followers({ audience })).data!.audience;
    expect(await by('industry', 'function', 'country', 'area', 'companySize')).toEqual([
      { by: 'industry', groups: [{ name: 'Software Development', followers: 33 }, { name: 'IT Services', followers: 5 }, { urn: 'urn:li:industry:9999', followers: 2 }] },
      { by: 'function', groups: [{ name: 'Quality Assurance', followers: 12 }] },
      { by: 'country', groups: [{ name: 'United States', followers: 60 }] },
      { by: 'area', groups: [{ name: 'London Area', followers: 84 }] },
      { by: 'companySize', groups: [{ name: '1 employee', followers: 29 }, { name: '2 to 10 employees', followers: 6 }, { name: '10001 or more employees', followers: 3 }] },
    ]);
    const asked = h.linkedin.requests.map(({ url, headers }) => [decodeURIComponent(url.pathname + url.search), headers.has('linkedin-version')]);
    expect(asked).toEqual(expect.arrayContaining([
      [`/rest/organizationalEntityFollowerStatistics?q=organizationalEntity&organizationalEntity=${organization}`, true],
      ['/v2/industryTaxonomyVersions/DEFAULT/industries?ids=List(4,96,9999)', false],
      ['/v2/functions?start=0&count=100', false],
      ['/v2/geo?ids=List(103644278)', false],
      ['/v2/geo?ids=List(90009626)', false],
    ]));
    // How many follow the Page, how many are new, and those.
    expect(asked).toHaveLength(7);
    // Kept for an hour, and the ten largest; the names of these are LinkedIn's own, which needn't be asked for.
    h.linkedin.requests.length = 0;
    expect((await by('seniority', 'seniority'))).toEqual([
      { by: 'seniority', groups: ['Unpaid', 'Training', 'Entry-level', 'Senior', 'Manager', 'Director', 'Vice President (VP)', 'Chief X Officer (CxO)', 'Partner', 'Owner'].map((name, index) => ({ name, followers: 99 - index })) },
    ]);
    expect(h.linkedin.requests).toEqual([]);
  });

  it('gives the URNs of what LinkedIn does not name, and nothing for a Page without followers', async () => {
    const { h, followers } = await admin();
    expect((await followers({ audience: ['industry'] })).data!.audience).toEqual([{ by: 'industry', groups: [] }]);
    expect(h.linkedin.find('GET', '/v2/')).toEqual([]);
    const { h: other, followers: ofOther } = await admin();
    other.linkedin.audience = { followerCountsByGeoCountry: [{ geo: 'urn:li:geo:1', followerCounts: { organicFollowerCount: 3 } }] } as never;
    other.linkedin.refuse('/v2/geo', 403, 'Not enough permissions');
    expect((await ofOther({ audience: ['country'] })).data!.audience).toEqual([{ by: 'country', groups: [{ urn: 'urn:li:geo:1', followers: 3 }] }]);
    expect((await ofOther({ audience: ['age'] })).isError).toBe(true);
    expect((await ofOther({ audience: [] })).isError).toBe(true);
  });

  it('is offered only with the setting that lists Pages', async () => {
    expect((await offeredTools(await harness({ scopes: LIST_PAGES_SCOPES }))).linkedin_get_page_followers!.description).toBe(
      'Says how many follow a LinkedIn Page the signed-in member is super admin of, and how many new followers it got in a period, or on each day of it. ' +
        "LinkedIn doesn't tell who they are, but with audience, what they do and where. It counts new ones for the past 12 months, up to 2 days ago.",
    );
    expect(await offeredTools(await harness({ scopes: [...STATISTICS_SCOPES, ...PAGE_SCOPES] }))).not.toHaveProperty('linkedin_get_page_followers');
  });
});

describe('linkedin_get_page_visits', () => {
  const organization = 'urn:li:organization:5';
  const admin = async () => {
    const clock = new FakeClock();
    clock.time = Date.parse('2026-12-30T01:00:00Z');
    const h = await harness({ scopes: LIST_PAGES_SCOPES, clock });
    h.linkedin.pageRoles = [['5', 'ADMINISTRATOR'], ['6', 'CONTENT_ADMINISTRATOR']];
    return { h, visits: (args: object = {}) => call(h, 'linkedin_get_page_visits', { organization: '5', ...args }) };
  };

  it('says how often a Page was looked at in a period, and on each day of it by how many', async () => {
    const { h, visits } = await admin();
    const period = { from: '2026-10-31', to: '2026-11-02' };
    expect((await visits(period)).data).toEqual({ organization, ...period, views: 60 });
    expect(h.linkedin.requests.map(({ url }) => decodeURIComponent(url.pathname + url.search))).toEqual([
      `/rest/organizationPageStatistics?q=organization&organization=${organization}&timeIntervals=(timeRange:(start:${Date.UTC(2026, 9, 31)},end:${Date.UTC(2026, 10, 3)}),timeGranularityType:DAY)`,
    ]);
    expect((await visits({ ...period, daily: true })).data).toEqual({
      organization,
      ...period,
      views: 60,
      days: [{ date: '2026-10-31', views: 10, visitors: 1 }, { date: '2026-11-01', views: 20, visitors: 2 }, { date: '2026-11-02', views: 30, visitors: 3 }],
      countedAt: '2026-12-30T01:00:00.000Z',
    });
    expect(h.linkedin.requests).toHaveLength(1);
  });

  it('counts the past month unless it is told which days, and leaves out what LinkedIn does not say', async () => {
    const { h, visits } = await admin();
    expect((await visits()).data).toMatchObject({ from: '2026-11-30', to: '2026-12-30' });
    expect((await visits({ to: '2026-10-31' })).data).toMatchObject({ from: '2026-10-01', to: '2026-10-31' });
    // None of the days still to come, on which nobody can have come yet.
    expect((await visits({ to: '2027-01-31' })).data).toMatchObject({ from: '2026-11-30', to: '2026-12-30' });
    expect((await visits({ from: '2026-12-29', to: '2027-01-31' })).data).toEqual({ organization, from: '2026-12-29', to: '2026-12-30', views: 30 });
    expect((await visits({ from: '2026-12-30' })).data).toEqual({ organization, from: '2026-12-30', to: '2026-12-30', views: 10 });
    expect(h.linkedin.requests.at(-1)!.url.search).toContain(`end:${Date.UTC(2026, 11, 31)}`);
    const element = (day: string | undefined, allPageViews?: object) => ({ ...(day && { timeRange: { start: Date.parse(day) } }), totalPageStatistics: { views: { allPageViews } } });
    h.linkedin.on('/rest/organizationPageStatistics', () => Response.json({ elements: [element('2026-12-03', { pageViews: 4 }), element('2026-12-01', { pageViews: 5, uniquePageViews: 0 }), element('2026-12-02'), element(undefined, { pageViews: 9 }), {}] }));
    expect((await visits({ from: '2026-12-01', daily: true })).data).toMatchObject({ views: 9, days: [{ date: '2026-12-01', views: 5, visitors: 0 }, { date: '2026-12-03', views: 4 }] });
    h.linkedin.reset();
    h.linkedin.on('/rest/organizationPageStatistics', () => Response.json({}));
    expect((await visits({ from: '2026-12-02', daily: true })).data).toMatchObject({ views: 0, days: [] });
  });

  it('refuses periods that make no sense, or too many days, before asking', async () => {
    const { h, visits } = await admin();
    expect((await visits({ from: '2026-12-31' })).text).toBe('2026-12-31 is still to come. Pass an earlier day as from.');
    expect((await visits({ from: '2026-12-31', to: '2027-01-31' })).text).toBe('2026-12-31 is still to come. Pass an earlier day as from.');
    expect((await visits({ from: '2026-10-02', to: '2026-10-01' })).text).toBe('from (2026-10-02) is later than to (2026-10-01), so nothing can match. Swap the dates.');
    expect((await visits({ from: '2026-01-01', to: '2026-04-03', daily: true })).text).toBe('That is 93 days; one call gives the numbers of 92 at most. Make several, or leave out daily for the sums.');
    expect((await visits({ since: '2026-10-01' })).text).toContain('Unrecognized key: "since"');
    expect(h.linkedin.requests).toEqual([]);
    expect((await visits({ from: '2026-01-01', to: '2026-04-02', daily: true })).data!.days).toHaveLength(92);
  });

  it('says who gets them when LinkedIn refuses, and is offered only with the setting that lists Pages', async () => {
    const { visits } = await admin();
    expect((await visits({ organization: '6' })).text).toBe(
      "LinkedIn didn't give the visits of the Page https://www.linkedin.com/company/6/: Not an administrator. Only a Page's super admins get them: " +
        "check your role on the Page, and that it is the right one. Signing in again won't help with that.",
    );
    expect(await offeredTools(await harness({ scopes: [...STATISTICS_SCOPES, ...PAGE_SCOPES] }))).not.toHaveProperty('linkedin_get_page_visits');
  });
});

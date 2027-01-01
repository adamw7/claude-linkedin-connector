# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Remote server: `doctor` says when your proxy still takes connections over TLS 1.2, and how to have it take TLS 1.3 only.
- Claude knows what is turned off, such as commenting, acting as a Page or statistics, and tells you how to turn it on when you ask for it. Before, it could
  only say that it can't do that.
- Local mode: the connector's log messages, which Claude Desktop [keeps in a file](README.md#troubleshooting), say which tool calls failed and how, with
  LinkedIn's ID for the request, but never the text of a post. Before, a failure left no trace there.
- Remote server: the [log](docs/deployment.md#monitoring) says why `/mcp` refused an access token, and whose it was: the connection has ended, the member is no
  longer allowed, or the token can't be read, as after a change of `SERVER_SECRET`. Before, it only had the `401`.
- Remote server: when LinkedIn can't be reached while someone signs in, the log says how each of its addresses failed. Before, it had one error code for all.

### Changed

- Local mode: the connector keeps the [statistics](docs/usage.md#how-your-posts-did) LinkedIn gave for an hour also for your other conversations, in
  `statistics.json` [on your computer](README.md#files-on-your-computer). Before, each asked LinkedIn again, which allows some apps only 100 requests a day.
- `login`, `status` and `logout` in a terminal use the settings of Claude Code or, if you added the connector there by hand, Claude Desktop, as `doctor` does,
  unless the terminal has a Client ID or access token of its own. Before, `login` asked for a LinkedIn app right after `setup` had been given one.
- The connector starts a little faster, by about a tenth.
- Listing your posts, comments or drafts without a search, and reading or searching your connections, takes less time, above all when you have many.
- Remote server: listing the tools takes about a third less time, and calling them a little less, as what Claude is told of them is only worked out once.
- When Claude changes a draft, it learns what the draft was before, so it can put back a day or images it left out by mistake. When it publishes a post in the
  place of a draft that said something else, it learns what was in that too, as the draft is then deleted. Local mode only.

### Fixed

- With comments, Pages or statistics turned on, the connector asks LinkedIn only for what an app with the Community Management API can grant. Before, it also
  asked for `openid`, `profile` and `email`, which LinkedIn doesn't list for that product, and for which it refuses the whole sign-in. That app then does for
  signing in and posting too. It wasn't tried with a real one yet: if you have one, [say whether it works](https://github.com/adamw7/claude-linkedin-connector/issues/184).
  Sign-ins you have stay as they are. Without an email address from LinkedIn, `LINKEDIN_ALLOWED_MEMBERS` of a remote server then takes member IDs, and the
  server warns if it has emails. To ask for the old ones, set `LINKEDIN_SCOPES`. `setup --yes` doesn't bring them back when you turned these on by hand, such as
  with `LINKEDIN_COMMENTS=true`.
- Commenting and reacting as a LinkedIn Page, and turning comments on its posts off or on: **Post as LinkedIn Pages** now also asks for the permission
  LinkedIn has for that, `w_organization_social_feed`. By its documentation, LinkedIn refuses it without, for which the connector told you to check your role
  on the Page. It takes a new sign-in, which Claude asks for when you first want this. If `setup` added the connector, run
  `npx claude-linkedin-connector@latest setup --yes --pages` first; if you list the permissions in `LINKEDIN_SCOPES`, add it there. Posting as a Page goes on
  without.
- Comments and replies go to LinkedIn as you wrote them. Before, characters such as `( ) * _ #` in them had a backslash before them, as posts need but
  comments don't. Like the permission for Pages, this follows LinkedIn's documentation, and wasn't tried with a real app yet.
- When LinkedIn refuses a permission, the connector says which app it takes, and which settings to turn off for the one you have.
- In Claude Code, Claude now learns what to do about what a tool returns, such as to ask whether you meant a company with nearly the same name, to warn you
  that editing a Page's post takes away the tags of people in it, or that a draft couldn't be deleted after it was published. This was only in the
  descriptions of the results, which Claude Code doesn't give to Claude. Now it is in the results, whenever it applies.
- The README, `setup`, the extension's settings, Claude and the messages about a failed sign-in no longer tell you to add LinkedIn's Community Management API,
  which comments, Pages and statistics need, to the app you have. LinkedIn only takes applications for it from an app without other products, and [from
  registered organizations](README.md#tools).
- Remote server: on the page to upload one image, document or video, choosing another file replaces the first. Before, you got the codes of both to copy. What
  the page says of a file it refused goes away once you choose another.
- In an app that can't show the connector's own question, your yes to a post counts only for the LinkedIn account you were asked about. Before, it still held
  after you switched to another account.
- The question whether to publish a post shows the description of an image or a link on one line, so that text in it can't pass for a part of the question.
- When a post is published but its draft can't be deleted, Claude says so, so that you don't publish it twice.
- Claude gives the number of times the video of a Page's post was played also when LinkedIn refuses the post's other numbers. Before, it only gave the error.
- When you give Claude the address of a Page to tag, such as linkedin.com/company/12, it asks LinkedIn for the name with **List my LinkedIn Pages** on. Before, it
  took the one it had tagged the Page with, even if that was wrong or the Page has another name now.
- Companies with brackets in their name, such as [24]7.ai, can be tagged. Before, the post showed the tag as it was typed, and editing a Page's post that had
  such a tag broke it.
- When you ask how your posts did in a period, Claude counts up to today and says so if it is all still to come. Before, it could say that there was nothing.
- `setup --scopes "" --comments`, or with another of those options, keeps the default permissions. Before, it asked LinkedIn only for those the option adds.
- Remote server: `TRUST_PROXY` takes `yes`, `no`, `on` and `off`, as the other yes/no settings do.
- Remote server: it keeps running when nobody reads its log any more, as when a log collector crashed. Before, the next request ended it.
- Remote server: someone who uploads a large file over a slow connection, on the upload page or in a request, no longer keeps everybody else from using images,
  documents and videos. Before, a video of 50 MB or more had the others told that the connector is busy, for as long as it took to come in. An upload of which
  nothing comes for 30 seconds, as when a phone lost its connection, is given up. See [what the server needs memory for](docs/deployment.md#memory).

### Security

- A small AVIF image made for the purpose could take gigabytes of memory to convert. On a remote server, that could take the server down for everyone, also when
  it was just the preview image of a page someone shared. Such images are now refused, and no image gets more memory than one of the largest size allowed
  needs. Only 0.9.0 has this problem: if you run a remote server, update it.
- The question whether to publish a post shows spaces and invisible characters in the address of its link as codes such as `%20`, so that they can't pass for
  words of the question or turn its text around, and the post has the link that way too. It leads to the same page. Links with a name before the site's, such as
  `https://linkedin.com@example.com`, which leads to example.com, are refused.
- The connector no longer runs with `NODE_TLS_REJECT_UNAUTHORIZED=0` in its environment, which has Node.js take any certificate, so that others on the network
  could read your LinkedIn token and Client Secret. It says so instead. If you set that for a company proxy, remove it and set `NODE_EXTRA_CA_CERTS` to the
  proxy's certificate, as [the README says](README.md#behind-a-company-proxy).
- Link previews, images, documents and videos are only fetched over HTTPS, so that nobody on the way can swap them. A link that starts with `http://` is tried
  over HTTPS, as browsers do, also when a site redirects to one; if the site doesn't offer that, Claude says so. Your post still has the link with `http://`, if you gave it that way.
- Remote server: browsers are told to open its domain over HTTPS only, for a year (`Strict-Transport-Security`). If something else on that domain needs plain
  HTTP, on any port, [have your proxy remove the header](docs/deployment.md#behind-your-own-proxy).

## [0.9.0] - 2026-12-31

### Added

- Claude can say how often the video of one of your posts was played, by how many people and for how long, or compare those of several posts. This comes
  with **Post statistics**. For the video of a Page's post, it takes **List my LinkedIn Pages** and **Read my LinkedIn Pages**.
- Claude can say how many people follow you, and how many new followers you got in a period or on each day (`linkedin_get_followers`): "How many people follow
  me, and how many are new this month?" Turn on **Profile statistics** (`--profile-statistics` for `setup`, or `LINKEDIN_PROFILE_STATISTICS=true`) and sign in
  again. It needs LinkedIn's Community Management API.
- Claude can say how many follow a LinkedIn Page you are super admin of, and how many new followers it got in a period or on each day, by themselves and
  through ads (`linkedin_get_page_followers`). This comes with **List my LinkedIn Pages**.
- Claude can say what the followers of a Page have in common, by industry, job function, seniority, country, area and size of their company, and how often the Page
  itself was visited, in a period or day by day (`linkedin_get_page_visits`). Both come with **List my LinkedIn Pages**.
- Claude can say how people reacted to a post of a Page you administer, or to a comment on it: how many reactions of each kind there are, and the latest
  (`linkedin_list_page_reactions`). LinkedIn doesn't tell their names. This comes with **Read my LinkedIn Pages**.
- Claude can show an image with a comment or a reply: "Reply with chart.png from my Downloads."
- AVIF images are converted to JPEG or PNG by themselves, as HEIC and WebP ones are, also for link previews. Before, Claude asked you to do that.
- Remote server: `doctor`, run with the server's settings as in its container, [looks for what is wrong with it](docs/deployment.md#checking-it): whether `PUBLIC_URL`
  leads to it, its certificate, whether your proxy passes on the `Host` header and photos, and whether `TRUST_PROXY` and the `SERVER_SECRET` of each replica are right.
- Remote server: the consent screen and the upload page are in the language of your browser, if that is German, Spanish, French, Italian, Dutch, Polish or
  Portuguese. `LINKEDIN_LANGUAGE` sets another.
- Claude can turn comments on your post, or your Page's, off and on again (`linkedin_set_commenting`). As LinkedIn deletes all comments a post has when
  they are turned off, the question whether to do it says so. Like commenting, this needs LinkedIn's Community Management API.

### Changed

- What Claude publishes from a link is what you saw in the preview, or were asked about: the file or page isn't downloaded again, which with a large video could
  take longer than Claude waits for. If you replace a file, have Claude preview the post again, or say no when it asks.
- Claude finds the last 1,000 posts and the last 1,000 comments it published for you, by their words or date, and can undo changes to them. Before, it was
  100 of each. Local mode only.
- Posts with several HEIC or WebP photos are quicker to preview and publish: a photo that was converted for the preview isn't converted again for the post,
  and in local mode several are converted at once, which makes that about three times as fast.
- What Claude has to read about the connector's tools is a third shorter, which leaves more room for your conversation.
- With the [`use-linkedin` skill](docs/usage.md#fewer-steps-with-a-skill), Claude also takes the shortest way when you ask how your posts or Pages did, how many
  people follow you, or for help with your profile. It looks for a comment that timed out before it has you check, says how to turn on what is missing, and
  knows what a remote server can't do. In Claude Code, `npx claude-linkedin-connector@latest setup --yes --skill` or a plugin update gets it; elsewhere,
  upload it again.
- The [README](README.md#configuration) and `.env.example` say that the connector doesn't load a `.env` file by itself, and how to have Node.js do it. The README also says
  where to [report a problem](README.md#troubleshooting), with a form that asks for what it takes to look into it, and [`CONTRIBUTING.md`](CONTRIBUTING.md) how to
  suggest or make a change.
- The [demo video](docs/demo/claude-linkedin-connector-demo.mp4) shows the question whether to publish as it is now, with **Yes, go ahead** to turn on, and how to
  ask how a post did.
- The [usage guide](docs/usage.md) shows the question you approve a post with, compares [local mode with a remote server](docs/usage.md#local-mode-or-a-remote-server),
  says what [LinkedIn counts](docs/usage.md#how-your-posts-did) for your own posts and for a Page's, and [what to do](docs/usage.md#if-something-goes-wrong) when something
  doesn't work. It no longer says that Claude reads your data export from a link in local mode, which it doesn't.
- Remote server: the [log](docs/deployment.md#monitoring) says more about what goes wrong. `linkedin_sign_in_failed` has LinkedIn's reason when it sends
  someone back without signing them in, `client_metadata_failed` why the app someone connects couldn't be looked up, and `host_refused` which `Host` header
  was refused. `http_request` names the `member`, so you can tell who reached the rate limit. For a link that couldn't be fetched, `tool_call` has the HTTP
  status or the network error's code.

### Fixed

- Claude tells you before you approve a post, and not after, when LinkedIn won't take its document or video: a PDF of more than 300 pages, a Word,
  PowerPoint or Excel file with a password, an old Excel file (`.xls`), or a video shorter than 3 seconds or longer than 30 minutes. It also warns
  you of a protected PDF, as LinkedIn can't process one that takes a password to open.
- The question whether to publish a PowerPoint file with a Word file in it no longer calls it a Word file.
- When you have to sign in before something is published, the question whether to publish it follows right away. Sometimes Claude had to try again first.
- Remote server: when a setting is missing or wrong, the log says so in JSON too, as `start_failed`. Before, that one line was plain text, which log collectors
  can drop.
- Claude's app hears from a preview from the start, also while the post's photos and files are loaded. Before, an app that waits a minute for news could
  give up on one with many photos.
- `doctor` no longer shows an error of its own when something on your network answers in LinkedIn's place, but says so.
- `doctor` no longer reports a problem because it can't read the settings of the Claude Code plugin or the Claude Desktop extension. It says that it can't,
  and what to do instead. Before, it also told users of the plugin to run `setup`, after which Claude Code had the connector twice.
- Claude finds the people you know at a company also when you leave out its "&" or "and": "Procter Gamble" finds those at Procter & Gamble, and "Ernst Young"
  those at Ernst & Young. Before, it said that you know nobody there.
- Once you have Claude delete a post, your own comments there are no longer listed as if they still existed, neither those in your data export nor those made
  with Claude. Local mode only.
- When LinkedIn is down for a moment and names the time to try again at, instead of the seconds to wait, the connector tries again by itself. Before, that
  failed at once.

### Security

- Remote server: a link to the upload page stops working when the connection it was made for is ended, or its member is taken off
  `LINKEDIN_ALLOWED_MEMBERS`. Before, files could still be uploaded to their LinkedIn account with it, though not published, for up to half an hour.

## [0.8.0] - 2026-12-30

### Added

- Claude can say how your posts did: impressions, members reached, reactions, comments, reposts and more, for one post or all of them,
  in all, within a period or day by day. Turn on **Post statistics** (`--statistics` for `setup`, or `LINKEDIN_STATISTICS=true`) and
  sign in again. It needs LinkedIn's Community Management API. For the posts of a LinkedIn Page you are super admin of, in the past 12
  months, turn on **List my LinkedIn Pages** instead, as below.
- Ask which of your posts did best: Claude compares up to 20 in one go. It also keeps the numbers for an hour, as LinkedIn allows some apps only 100
  requests a day.
- Claude can read the posts of LinkedIn Pages you administer, whoever published them, and what people comment on them, so you can have it
  find a post, sum up the comments or answer them. Turn on **Read my LinkedIn Pages** (`--read-pages`, or `LINKEDIN_READ_PAGES=true`) and
  sign in again. It needs the Community Management API too. [What it can read](docs/usage.md#comments-and-pages).
- You can name the LinkedIn Page to post as, instead of looking up its ID. Turn on **List my LinkedIn Pages** (`--list-pages`, or
  `LINKEDIN_LIST_PAGES=true`) and sign in again. It is a setting of its own because LinkedIn's permission for it also covers changing
  your Pages, which the connector never does. It needs the Community Management API too.
- Claude finds the posts you didn't publish with it, back to your first one: save LinkedIn's data export in your Downloads folder and ask
  for a post by its words or date, to read, edit or delete it. [How to get the export](docs/usage.md#find-your-older-posts). Local
  mode only.
- Claude can help with your LinkedIn profile: it reads your headline, summary, positions, education, skills and more from the same
  export, but not your address or date of birth. [How it works](docs/usage.md#work-on-your-profile). Local mode only.
- Claude finds the comments you made with it from any conversation, and your others in the same export, by their words or date
  (`linkedin_list_comments`). Local mode only.
- You can keep others from reposting a post: say so when you ask for it. The question whether to publish then says that nobody can.
- A video can have captions, as an SRT file in English, and a thumbnail of your own. The question whether to publish names both.
- Claude can reply to a comment when you give it the comment's link, and change the text of your own comments and replies
  (`linkedin_edit_comment`). Like commenting, this needs LinkedIn's Community Management API. In local mode, the question whether to
  edit one lists the words that change, and you can undo the edit, or get a deleted comment back.
- Claude can react to a comment or a reply when you give it the link to it, and take that back. Before, it could only react to posts.
- Remote server: if LinkedIn gives your app refresh tokens, as it does for approved partners, Claude stays connected for up to a year.
  Before, everyone had to reconnect after 60 days. The [log](docs/deployment.md#monitoring) says when a connection was renewed
  (`member_renewed`) and when LinkedIn didn't renew one (`linkedin_refresh_failed`).
- `setup` for Claude Code offers to add the [`use-linkedin` skill](docs/usage.md#fewer-steps-with-a-skill), with which Claude takes fewer
  steps, and updates it along with the connector. Before, you had to copy the file yourself. If the connector is set up already, run
  `npx claude-linkedin-connector@latest setup --yes --skill`.
- Post photos from your phone: with a remote server, Claude gives you a link to a page where you pick images, a document or a video, which go straight to
  your LinkedIn account, without being published. Before, only files with a link of their own worked. [How it works](docs/usage.md#files-claude-can-use).
- Claude sees the images of a post before you publish it, so it can describe them to people who can't see them, and tells you when a description is
  missing. It also knows what readers see of the text before they choose "…more".
- iPhone photos (HEIC) and WebP images are converted to JPEG or PNG by themselves, also for link previews. Before, you had to do that yourself. The copy
  doesn't say where a photo was taken.
- Keep a post as a draft on your computer, with the day you mean to publish it, and ask Claude which are due. Nothing is published by itself. Local mode
  only. [How drafts work](docs/usage.md#drafts).
- Before anything is published, changed or deleted, the connector asks in the language you have LinkedIn in: German, Spanish, French, Italian, Dutch,
  Polish or Portuguese, besides English. That starts with your next sign-in, or right away with `LINKEDIN_LANGUAGE`.
- Tag a company again without looking up its ID: Claude remembers those you tagged. With **List my LinkedIn Pages** turned on, the address of any company's
  Page is enough.
- Signing in with a browser on another computer, as over SSH, needs no tunnel any more: paste the address of the page that can't be reached into the
  chat, or into the terminal after `login`.
- `npx claude-linkedin-connector@latest doctor` looks for what keeps the connector from working in Claude Code, and says how to fix it.
- Ready-made requests such as **Draft a post**, **Who do I know at …** and **What's due today?**, in apps that have a menu for them. In Claude Code, type
  `/mcp__linkedin`.
- Claude tells you when a new version of the connector is out, and how to get it. For that, the local connector asks npm's registry for the version number once
  a day; to turn it off, set `LINKEDIN_CHECK_UPDATES=false`, or turn off **Tell me about new versions** in the Claude Desktop extension's settings.
- The connector is a [Claude Code plugin](README.md#other-ways-to-install-locally) too, which brings the skill and can update itself.

### Changed

- The question whether to publish names the file of a document or video as well as its title, says which folder or website each file is
  from, and has all that above the text: `With the document "Q3-final.pdf" (PDF, 340 KB) from /Users/ada/Downloads, titled "Q3 results".`
  Before, it had only the title, below the text, so you couldn't tell if it was the right file.
- With several images, that question has room for longer names, and shortens those that are longer still in the middle. Before, it cut
  them off after 15 characters, so photos and screenshots, whose names differ only at the end, all looked the same.
- When Claude posts, comments or reacts as a LinkedIn Page, the question links to the Page, and has its name if you turned on **List my
  LinkedIn Pages**. So do the messages when LinkedIn refuses it. Before, they had only the Page's number.
- When LinkedIn retires the version of its API that the connector uses, the connector switches to the closest version LinkedIn still
  has, which differs the least from the one it was tested with. Before, it took the newest.
- Remote server: give the container 1 GB of memory instead of 768 MB, as converting images takes more for a moment. With [`deploy/`](deploy), it may now use
  that much at most; if you raised `MEDIA_MEMORY`, set `CONNECTOR_MEMORY` in `.env` to about 900 MB more than that. If you have a proxy of your own in front,
  let it pass requests of up to 100 MB to `/upload`, and keep the header `X-Upload-Ticket` out of its logs.
  [About the upload page](docs/deployment.md#the-upload-page).

### Fixed

- Asking for your posts about "AI" finds only those: words now match from their start. Before, it also found those with "said" or
  "email".
- Asking which VPs you know finds them: "VPs" now means the same as VP and "vice presidents". Before, it found nobody.
- A document behind a download link keeps its whole name when the site leaves out the quotes around one with spaces. Before,
  "Q3 board results.pdf" was published with the title "Q3" if you gave no other.
- When you approve access to LinkedIn in one browser tab and cancel in another while the first is still finishing, Claude says that
  you are signed in, as you are. Before, it said that the sign-in had failed.
- When a proxy or gateway answers instead of LinkedIn with a web page that has no title, the error message gives only the text people
  would see on that page. Before, it could be full of the page's style sheets and scripts.
- The preview card of a link has the page's own title, description and image also when a script on the page holds a template for others.
  Before, the card could be published with a title such as "{{title}}".
- Remote server: in the last minute before a connection's 60 days are over, Claude renews it, or asks you to reconnect, as it does after
  that. Before, its calls failed with the advice to disconnect the connector and connect it again.
- When Claude names a comment to delete and another post than the one it is on, the connector says so and does nothing. Before, it asked you
  about the wrong post, and sent LinkedIn that one with the comment's number.
- A post is published as it is when Claude leaves the post to repost blank. Before, that was refused, as if there were one that couldn't be
  found.

### Security

- To approve what Claude is about to do on LinkedIn, turn on **Yes, go ahead** in the connector's question, then accept it. Before,
  accepting was enough, which apps that are told never to ask you, such as Codex with full access, can do by themselves: a post
  could go out without anybody having seen the question.
- Your app may ask you before Claude checks a post with `linkedin_preview_post`, as that opens the links in it. Before, the connector
  told apps that the tool only reads, so they could let Claude open any link without asking, and with it send its owner something from
  your conversation, if a page had talked Claude into that. For the same reason, `linkedin_read_connections` no longer opens links on
  your own computer: save the file in one of the folders Claude may read.
- On your own computer, the LinkedIn token is encrypted from your next sign-in on, with a key in the macOS Keychain, the keyring on Linux or
  your Windows account's data protection. Before, anybody with a copy of the file, such as one from a backup, could post as you until the
  token expired. To encrypt it now, ask Claude to sign you out and in again. If you use the connector in several apps, update it in all of
  them first: an older version can't read the new file, and asks you to sign in again. Where there is no keychain, the file stays as it
  was. [How it is stored](README.md#files-on-your-computer).
- Windows: signing in, and `setup` for Claude Code, start only programs from Windows' own folder and your `PATH`. Before, a
  `rundll32.exe` in the folder that Claude Code runs in, such as a project you downloaded, could run instead of the one that opens your
  browser.

## [0.7.0] - 2026-12-28

### Added

- When LinkedIn refuses something or fails, the error gives LinkedIn's ID for the request, which its support asks for. A remote
  server logs it too, as `linkedinRequestId`.
- Link previews, and images, documents and videos behind links, work on networks where the internet can only be reached through
  a proxy. Before, only LinkedIn itself could be reached there. The [README](README.md#behind-a-company-proxy) says how to set
  the proxy up.
- A wrong Client ID or Client Secret is reported before LinkedIn's sign-in page opens, and `setup` for Claude Code asks for them
  again right away. Before, a wrong Client ID only showed as an error on LinkedIn's page, with Claude or `setup` still waiting, and a
  wrong Client Secret only after you had approved access.
- `setup` for Claude Code lets you correct a mistake without starting over. When signing in fails, or LinkedIn shows an error and you
  press Ctrl+C, it asks whether to try again or to enter the Client ID and Client Secret again. Before, it ended, and you had to run it
  once more.
- While `setup` waits for the Client ID, Enter opens the LinkedIn page where you create your app or copy its credentials, and puts
  the redirect URL your app needs on the clipboard.
- The question whether to edit a post published from Claude on your computer lists the words that change, unless there are many,
  such as "Tuesday" → "Wednesday", also in languages written without spaces, such as Chinese, Japanese and Thai. Before, it had only
  the whole new text, in which you had to find them.
- You can undo an edit of such a post: Claude gets the text it had before, as it already does when it deletes one.
- The question whether to publish shows how Claude describes your images to screen readers, and the description on a link's
  preview card, which are published with them.
- When there is more to approve than the 4,000 characters apps show, as with long descriptions of images, the question starts with
  how many are missing, so that you can ask Claude for them first. Before, its end was missing without a word.
- `setup --no-ask-approval` turns off **Ask before publishing** in Claude Code, and `--ask-approval` turns it on again. Before,
  only the Claude Desktop extension had a setting for it.
- Remote server: the log says for everything published, edited or deleted how it was approved (`approval`): `app` when the
  connector asked, `claude` when Claude did.
- A [skill for Claude](docs/usage.md#fewer-steps-with-a-skill), `use-linkedin`, teaches it to use the connector with fewer calls
  and questions: the shortest way to do each thing, searching a large network without listing it, and when trying again would
  publish something twice.
- When you ask about a person or company that none of your connections match, Claude is given the names spelled nearly the same, such as
  Goldman Sachs for "Goldmann Sachs", and can ask whether you meant one. Before, it could only say that you know nobody there.

### Changed

- Searching your connections finds a company however its name is written: "open ai" finds OpenAI, "jp morgan" finds JPMorgan and J.P.
  Morgan, "mcdonalds" finds McDonald's, and "Acme Inc." finds those who wrote only Acme. Counts per company put these spellings
  together too, so companies whose names differ only in the legal form, such as Delta Inc. and Delta Ltd, count as one.
- People are found without the marks in their name and with "ue" for "ü", as "obrien" for O'Brien and "Mueller" for Müller, and job
  titles by their plural, as "recruiters" for Recruiter.
- Installing with `npx` or `npm` is several times faster: the connector comes as one package of about 1 MB. Before, npm fetched 75
  more, with 3,000 files. The connector also starts faster.
- `setup` for Claude Code, run with `npx`, fetches what Claude Code will start and checks that it starts. Before, Claude Code
  fetched it when it first started the connector, which could take too long, and only then showed when that failed.
- The [README](README.md#quick-start) links straight to the Claude Desktop extension, instead of to the page of the latest release.
- `setup` for Claude Code ends with what to ask Claude first, and with the link to request your connections from LinkedIn, which
  takes it a while: without them, Claude can't say who you know at a company. If you are signed in already, it says as whom.
- Running just `claude-linkedin-connector` in a terminal shows how to get started. Before, it waited for messages from Claude, and
  looked as if it hung. `claude-linkedin-connector stdio` still does that.
- Asking for LinkedIn before the connector has a Client ID and Client Secret gets you a link to how to create the LinkedIn app they
  come from, and the command that asks for them in Claude Code. Before, the message only said to see the README.
- Asking for something before you are signed in, or once your sign-in has expired, takes one step less: when you approve access on
  LinkedIn's page, the connector goes on with what you asked for. Before, it reported an error, and Claude had to start again,
  for which it could need your permission once more. If you approved a post in the chat before you signed in, Claude still starts
  again before it goes out, as it learns only then as whom. In apps that show progress, the connector says that it is waiting for
  you to approve access in your browser.
- In apps that show the connector's question, you approve a post, edit, comment, reaction or deletion once instead of twice:
  Claude no longer asks in the chat before the connector does. In other apps, and with **Ask before publishing** turned off,
  Claude asks as before.
- A post of only text goes out with one step less: Claude no longer has to check it separately first. What LinkedIn would show
  differently than you may expect, such as Markdown, an `@mention` or a link without a preview card, is now in the question
  whether to publish.
- In apps that can't show the connector's question, publishing, editing and deleting now takes a code that Claude gets for exactly
  what would happen, and may pass on only once you have approved it. Only the connector can make it, so a page that Claude reads
  can't come with one. Before, the connector went ahead there without a check of its own. Among these apps are all that connect
  to a remote server with an MCP version before 2026. For a post, the code comes with the preview; other actions take Claude one
  more call. As before, you can turn this off with **Ask before publishing** or `LINKEDIN_ASK_APPROVAL=false`.
- The Claude Desktop extension's description lists the steps to create your LinkedIn app, one by one.
- The question whether to publish names the type and size of each file, and says which preview image a link has. Before, several
  images were only counted.
- Remote server: when required settings are missing, the error at startup names all of them. Before, it named some, and the next one
  only once those were set.
- Remote server: requests with images, documents or videos in them are read only while those under way have at most 30 MB
  together, so that many at once can no longer use up the server's memory. The others wait, and get `503` after 20 seconds; an
  account that has more than 30 MB under way or waiting gets `429`. A request of more than 256 KB has to say its size
  (`Content-Length`) and must not be compressed.

### Fixed

- With a Node.js version that is too old, such as 20, the connector and its `setup` say which one they need and how to get it.
  Before, they ended with a `SyntaxError`.
- When the Client Secret was entered as the Client ID, as when the two are swapped in the Claude Desktop extension's settings, the
  connector says so and doesn't use it. Before, LinkedIn's error message showed the secret in the conversation with Claude. A remote
  server doesn't start then, as the secret would be in the sign-in link of everyone who connects.
- A post or comment that never left your computer is no longer reported as one that may have been published anyway, nor is a
  post listed as unconfirmed, when none of LinkedIn's addresses could be connected to in time, the connection ended before it
  was secure, or a proxy turned it away. In the first two cases, the connector now also tries again by itself.
- When a company proxy doesn't let the connector through to LinkedIn, the error says so, and which addresses the proxy has to
  allow. Before, it said to check the internet connection.
- When LinkedIn can't be reached to finish or renew your sign-in, the message in the browser, in Claude and in the terminal says
  so and what to do. Before, it was just "fetch failed".
- Remote server: the log gives LinkedIn's HTTP status and error code also for refusals that the connector explains to the user, as
  in `UserInputError: LinkedInApiError: HTTP 403 ACCESS_DENIED`. Before, it had only `UserInputError`, as for a mistake of theirs.
- When LinkedIn has ended your sign-in, which shows only once you have approved a post, that approval still counts after you sign in
  again with the same account. Before, you had to approve the post a second time.
- With `LINKEDIN_ACCESS_TOKEN`, the first post, comment or reaction in each session is asked about once, and by the name of the
  account. Before, the question said "as you", then came again as if something had changed.
- What you approve is what gets published, also when the file behind a link changes in between: you are then asked again. Before, the
  connector loaded it again after your OK and noticed only a new name or title.
- Link previews, and images, documents and videos behind links, work with sites that send everything compressed. Before, the
  preview was empty, or the file was refused as one of the wrong type.
- A post on its way is finished and remembered also when the app that started the connector crashes or its terminal is closed. Before,
  the connector could end at once: the post came out, but was listed as one that may not have been published.
- The connector keeps running when the app stops reading its log messages. Before, the next message ended it.
- A dropped connection, or a problem of LinkedIn's that lasts only a moment, no longer fails a call that has to renew your sign-in
  first: the connector tries again. Posts, comments, edits, deletions and reactions are now sent again too, but only when no connection to
  LinkedIn could be made, so nothing is published twice.
- With a full disk, or a folder that can't be written to, you can go on using LinkedIn: that the connector can't save a renewed
  sign-in no longer fails every call. Failed attempts to save no longer leave files behind.
- Several Claude windows no longer overwrite each other's post history or sign-in after one of them was ended while saving. After a
  power cut, those files are no longer empty, and on Windows, saving them waits for a virus scanner that has them open.
- Several Claude windows open at once renew an expired sign-in once for all of them. Before, each did so by itself, and if LinkedIn
  accepted only the first, the others opened its sign-in page although you were still signed in.
- When LinkedIn has ended your sign-in while Claude does several things at once, or in several windows, all of them go on once you
  have signed in again. Before, only the first did, and the others told you to sign in once more.
- Searching your connections finds Chinese, Japanese and Korean names as they are usually written, in one word with the family name
  first, such as "李小龙" or "山田太郎". Before, it found nobody unless there was a space between the names.
- Searching your connections no longer mixes up different words in Hindi and other languages of India, Thai, Japanese, Korean and
  other scripts whose vowels or voicing are marks on a letter. Before, "राम" also found "रमा", "ガス" found "カス", and "이" found "임".
- Searching your connections finds names and companies however people type them in more languages: Persian and Urdu with the letters
  of an Arabic keyboard, Arabic words ending in ة or ى, Hindi without the dots under letters, Hebrew abbreviations with plain
  quotes, Greek in capitals, and the special letters of Ukrainian, Kazakh, Azerbaijani, Hausa and others.
- Searching your connections finds a company whose name goes on in another script without a space, such as "IBM" in "日本IBM" or
  "하이닉스" in "SK하이닉스".
- Link previews show accented and other special letters correctly for pages saved with a byte order mark, as some Windows editors
  do, when their server names another encoding. Pages in UTF-16 now get a preview too.
- Link previews work for pages that say they are in UTF-16 but aren't, as some .NET sites do. Before, the preview was empty.
- Link previews no longer miss a page's title, description or image when a script or style sheet before them has `<!--` in it.
- When a site checks for bots before it shows a page, as pypi.org does, Claude says that the page could not be read and asks for a
  title. Before, the preview card had the title of the check, such as "Client Challenge".
- `Connections.csv` can be read after Excel has saved it with semicolons, as it does in most of Europe, or as "Unicode Text", and
  when it is copied from a spreadsheet. Before, it was refused as not being LinkedIn's. Save it as "CSV UTF-8": Excel's plain "CSV"
  can damage letters with accents. Dates that Excel rewrote in its own language, such as "15. Sep 26" or "15.wrz.26", are read too.
- When you ask whom you connected with in a period, Claude learns how many connections have no date, or one that can't be read, and
  can tell you. Before, they were left out without a word, and a count could be too low.
- When a proxy or gateway answers with an error page instead of LinkedIn, the error has what the page says, such as "502 Bad
  Gateway". Before, it had the page's HTML code. When the answer is blank, the error gives the HTTP status's name instead of nothing,
  and errors no longer have a full stop on a line of its own or after an exclamation mark.
- `linkedin_delete_comment` takes a comment's ID copied out of its link, `urn:li:comment:(activity:…,…)`, without asking for the
  post too, which it names.
- Link previews use a page's next image when the first one it names has no web address, such as a placeholder built into the page.
  Before, the preview had none.
- Images, documents and videos passed as a `data:` URI with percent-encoded characters (`%2B` for `+`) arrive intact. Before, such a
  file was damaged but could still pass for a good one, and so be published. `DATA:` and `FILE:` in capitals work too.
- When you approve access on LinkedIn just before the sign-in link expires, Claude waits for the sign-in to finish. Before, it could
  report that signing in had timed out although the browser said that you were connected, and you were.
- When the connector's question whether to publish, edit or delete something is closed without an answer, Claude says so, and what to
  do if you never saw it. Before, it said that you had been asked and didn't approve, also in scripts (`claude -p`), where Claude Code
  closes the question by itself. [Approving a post](docs/usage.md#approving-a-post) says how to publish from a script.

## [0.6.0] - 2026-12-26

### Added

- The connector is listed in the official [MCP Registry](https://registry.modelcontextprotocol.io) as
  `io.github.adamw7/claude-linkedin-connector`, so apps that install connectors from there can find it.
- When the sign-in page can't be opened, as with Claude Code over SSH, the message with the link says how to sign in with
  the browser of another computer. Before, approving access there ended on a page that can't be reached, with no reason
  given.
- Claude can delete a comment by its link alone. Before, it had to give the post separately.

### Fixed

- Asking whether you are connected with someone by the address of their profile works however the address is written. Before,
  one copied from the browser, which ends in a slash, found nobody, and `linkedin.com/in/ann` found `linkedin.com/in/annsmith`.
- Searching your connections for words from different places, such as "software engineer at Google" or "Ann Acme", finds
  the people who have them all when nobody matches the text as a whole. Before, it found nobody.
- Searching your connections for "LinkedIn" finds the people who work there instead of everyone.
- The error for a date that can't be read says how to write it, instead of just "Invalid ISO date".
- When LinkedIn refuses a part of a video while it is uploaded, you stay signed in and Claude says that the upload failed.
  Before, the connector could take it for a rejected sign-in and sign you out, or blame your role on the Page.
- When LinkedIn says that a post it never confirmed is there after all, by refusing the same one as a duplicate, Claude lists
  it among your published posts, so it can edit or delete it. Before, it stayed among those that may or may not be on LinkedIn.
- Link previews show more characters that pages write as HTML entities, among them Polish, Romanian, Turkish, Hungarian and
  Baltic letters, arrows and fractions. Before, a title could come out as "Za&zdot;ó&lstrok;ć".
- A `#` within a word stays plain text after letters with marks of their own, as in Hindi, and after styled letters such as 𝐁.
  Before, the rest of the word became a hashtag.
- Searching your connections for "cofounder" finds Co-Founder too, and the other way round; so do "frontend", "backend" and
  "fullstack" with and without a hyphen. "Founder" now also finds Cofounder.
- Searching your connections for "Johnson and Johnson" finds Johnson & Johnson, and the two count as one company. Before, "&"
  and "and" were taken for different names.
- The message with a sign-in link says how many seconds are left when it is about to expire, instead of "valid for 0 minutes".
- Remote server: `TRUST_PROXY` can be written `True` or `FALSE`, and the error for a value that makes no sense names the
  setting. Before, the server stopped with just "invalid IP address: True".

## [0.5.0] - 2026-12-26

### Added

- Claude can post videos: MP4 files of up to 200 MB, or 100 MB on a remote server. A MOV, WebM, AVI or 3GP video gets a
  message saying to convert it to MP4.
- Claude can post polls with 2 to 4 options, open for 1, 3, 7 or 14 days.
- Claude can repost someone's post with your own comment above it, as in "Repost this with a line about why it matters".
- Posts can tag companies, when you tell Claude the exact name and the ID of their LinkedIn Page. LinkedIn doesn't let
  apps look those up, and shows the name as plain text if it doesn't match. The
  [usage guide](docs/usage.md#what-to-expect-when-posting) says where to find the ID.
- Before anything is published, edited or deleted, the connector itself asks for your OK, with the exact text, in apps that
  can show its question. Until now, only Claude's instructions said to ask. To leave it to Claude, turn off
  **Ask before publishing** in the Claude Desktop extension's settings, or set `LINKEDIN_ASK_APPROVAL=false`.
- `npx claude-linkedin-connector@latest setup` sets the connector up in Claude Code, without cloning the repository. Run
  it again with `--yes` to update.
- With comments and reactions turned on, Claude can delete a comment or reply you made and take back a
  reaction.
- Deleting a post you published from Claude on this computer gives back its text, so you can post it again if you change
  your mind.
- Claude shows how far a post with images, a document or a video has got, where the app you use Claude in shows
  progress, and warns you before you post a video of more than 50 MB from your computer.
- Before you approve a post, Claude warns you of images with more than 36 megapixels, which LinkedIn may refuse.
- Setup for Claude Code shows how to create the LinkedIn app, step by step, when it has to ask for the Client ID.
- The README says how to [update and uninstall](README.md#updating-and-uninstalling) the connector, and what to do if you
  have no LinkedIn Page to create the LinkedIn app with.
- Claude can search your connections by position, whatever the order of the words: "marketing director" finds Director
  of Marketing, "software engineer" finds Software Development Engineer, and "VP of Engineering" finds Vice President,
  Engineering.
- Claude can list the posts you published in a period, as in "What have I posted this month?".
- Claude knows how recent your connections export is, so it can tell you when newer connections are missing from it
  instead of answering "Who did I connect with this month?" with nobody.
- When there is no file by the name you gave, the message lists files with similar names, such as `Slides-final.pdf` for
  "slides.pdf", so Claude can ask whether you meant one of them.
- `npm run setup -- --no-comments` and `--no-pages` turn comments and reactions, or posting as Pages, off again.
- Remote server: apps can end a connection at `/revoke`. The
  [deployment guide](docs/deployment.md#how-sign-in-works) says what that does and doesn't cover.

### Changed

- The README is shorter and starts with a three-step quick start for Claude Desktop, Claude Code and Claude on
  the web. Details moved to the guides: what the connector does with files and connections to the
  [usage guide](docs/usage.md), how remote sign-in and rate limits work to the
  [deployment guide](docs/deployment.md), and development and releasing to [docs/development.md](docs/development.md).
- To post, comment or react as a Page, you can give Claude the address of the Page's admin view
  (`linkedin.com/company/<ID>/admin/`). A Page given by name now gets an explanation of where to find its ID.
- Messages about a setting name it as the Claude Desktop extension's settings show it, as well as by its
  environment variable, e.g. "Post as LinkedIn Pages" (`LINKEDIN_PAGES`).
- Searching your connections matches the start of words: "ING" finds ING Bank but no longer Boeing or Digital
  Marketing Agency, "EY" no longer finds Disney, and "Ann" finds Ann and Annette but not Joanna.
- A post or comment that is too long now says how long it is and how many characters to cut, e.g. "The post text is
  3214 characters long; LinkedIn allows 3000. Shorten it by at least 214 characters." Before, it only said the
  text was too long, and Claude, which can't count characters reliably, had to guess how much to shorten it.
- Checking a post warns when its text has a link but the post has no link preview: LinkedIn shows no preview card
  for a link in the text of a post published by an app, so Claude can offer to add one before you approve.
- Commenting on and reacting to a post give back the post's address on linkedin.com, so Claude can link you to it.
- A post's images are uploaded four at a time instead of one by one, so a post with many images is published sooner
  and is less likely to run into the time limit Claude sets for a tool call.
- The README and the guides are shorter, with each detail in one place. The README's troubleshooting table now
  lists only the problems no error message can explain: the connector's messages say how to fix what they report.
- A mistyped command or option, such as `lgoin` or `login --nobrowser`, is now reported in one line that suggests
  what you probably meant, instead of above the whole help text, which pushed the error off the screen.
- When `npm run setup` finds a Node.js older than 24, it now says where to get a newer one.
- `OAUTH_ALLOWED_REDIRECT_URIS` refuses a prefix that ends within the host name, such as `https://example.com*`, which
  also allowed `https://example.com.evil.example`. The remote server doesn't start with one: write
  `https://example.com/*`.
- Remote server: a post's images can add up to 100 MB, and the images, documents and videos of all requests together
  take up to 100 MB of memory, or `MEDIA_MEMORY`. More wait their turn, so several large posts at once no longer make the
  server run out of memory. The [deployment guide](docs/deployment.md#memory) now recommends 768 MB for the container.
- A connections search takes up to 100 companies or positions at once, each of up to 200 characters.
- The sign-in rate limit counts an IPv6 network (/64) as one client, which could avoid it by changing addresses.
- Running `npm run setup` again keeps the settings you don't give, including the Client ID, the Client Secret and the
  config scope: `npm run setup -- --yes --comments` turns on comments and changes nothing else. Before, it asked for
  the credentials again and reset the other settings to their defaults.
- Claude is told about Markdown and `@mentions` in an edited post or a comment too, not only when checking a new post.
- Finding a post you published from Claude takes its words in any order: "2.0 release" finds "the release of version
  2.0".
- A link given without `https://`, such as `example.com/blog`, gets a message saying how to write it instead of just
  "Invalid URL".
- Checking a post also warns about Markdown code (`` `like this` ``), italics, `__bold__`, strikethrough, tables and
  dividers, which LinkedIn shows literally.
- The remote server's log says why connecting failed: `oauth_refused` gives the reason a sign-in request was refused,
  such as a redirect address that isn't allowed, and `linkedin_userinfo_failed` tells when someone on
  `LINKEDIN_ALLOWED_MEMBERS` was refused because LinkedIn didn't say who they are.
- Log entries about signing in and malformed MCP requests carry the request ID too, and logged errors include their
  code and cause, so "fetch failed" comes with the reason, such as `ECONNREFUSED`.
- Setup for Claude Code asks again after an empty answer, and when the Client ID and Client Secret are mixed up, instead of
  stopping or failing only once you sign in. It says that the Client Secret stays hidden as you paste it, asks whether to
  replace an existing server before anything else, and says where to get Claude Code if it isn't installed.
- When signing in is cancelled or fails, the page in your browser says how to try again.
- The pages in your browser are clearer: an icon shows whether signing in worked, the page that asks for your consent
  lists what Claude will be able to do more legibly, and the address of your LinkedIn apps is a link. On a remote server's
  home page, one click selects the address to add to Claude.
- Claude asks before reacting to a post, as it does before commenting.
- Searching your connections returns at most 200 at a time, 50 unless Claude asks for more, and no longer gives first and
  last names apart from the whole name, so long lists take up less of the conversation. Claude can still page through all.
- Searching a large connections export by name is faster.
- When LinkedIn refuses a post because you published the same one before, the message links to that post, so you can see
  whether it is already out, and says to change the text to post it again.
- Error messages say more about what to do: when to try again after LinkedIn's rate limit, in minutes or hours; what to
  check when LinkedIn can't process an image, document or video; that a post to edit or delete may be deleted already; and
  why a link you gave couldn't be read, such as a page that doesn't exist or a site that needs a sign-in.
- Images, documents and videos that fail to upload because of a brief problem at LinkedIn or on the network are tried
  again, up to twice, before the post is given up.
- When you ask for a post to go out later, Claude knows that LinkedIn's API can't schedule posts or save drafts. It can
  tell you so before you approve the post, and give you the text to schedule in LinkedIn's own post editor.
- Before you change who can see a post or what is attached to it, Claude can tell you that the post has to be deleted and
  published again, which loses its comments and reactions.
- Opening a remote server's `/mcp` address in a browser shows how to add it to Claude, instead of an `invalid_token` error.

### Fixed

- A link preview's title and description showed most named HTML entities as written: a page whose title tag reads
  `We launched 2.0 &mdash; finally` got a card with `&mdash;` in it on LinkedIn. Entities for punctuation, symbols
  and accented letters (`&rsquo;`, `&hellip;`, `&eacute;` and the like) now become the characters they stand for.
- A link to a page in an encoding other than UTF-8, as older sites use (ISO-8859-2, Windows-1252, Shift_JIS), got a
  garbled preview title and description. The connector now reads the page in the encoding it names.
- When LinkedIn rejected the token in `LINKEDIN_ACCESS_TOKEN`, the connector suggested signing in again, which
  stored a token it then ignored, so every call kept failing. It now says to replace `LINKEDIN_ACCESS_TOKEN`, or to
  remove it to sign in through the browser, and `linkedin_login` says the same instead of signing in.
- After a sign-in failed, for example because the LinkedIn app lacks the product a setting needs, the next tool
  call gave the reason twice.
- `npm run setup` signed in with the `LINKEDIN_REDIRECT_URI` and `LINKEDIN_FILE_DIRS` set in your terminal, but
  didn't register them with Claude Code. Signing in again from Claude Code then used port 8723 after all, and the
  folders you had allowed weren't. Setup now registers both, also takes them as `--redirect-uri` and `--file-dirs`,
  and refuses a redirect URL the connector can't listen on, or a folder that doesn't exist, before registering anything.
- When you weren't signed in, Claude could suggest running `claude-linkedin-connector login` in a terminal. The
  Claude Desktop extension and `npm run setup` don't install that command, and it needs your LinkedIn app
  credentials in the terminal too. Claude now offers to sign you in itself, and `claude-linkedin-connector status`
  says how to sign in from the terminal, whichever way you started it.
- Someone a remote server turns away because they aren't in `LINKEDIN_ALLOWED_MEMBERS` is now told their LinkedIn
  member ID, which linkedin.com shows nowhere, so whoever runs the server can add it. The README and deployment
  guide now say that a listed email only matches an account's primary email, once LinkedIn has verified it.
- When LinkedIn didn't answer a request to publish a post or a comment in time, the connection to it broke, or it
  failed with HTTP 500, 502 or 504, the connector said to try again, although LinkedIn may have published it, and
  `linkedin_list_posts` didn't list it: trying again could publish it twice. It now says that the post or comment may
  have been published, and where to look for it before trying again. Claude can also tell you later which posts LinkedIn
  never confirmed.
- A post with emoji got contradictory lengths: the 3,000-character limit counted an emoji as one character, but the
  message saying how long a post was and how much to cut, and the character count of `linkedin_preview_post`,
  counted it as two. All of them now count an emoji as one character.
- An empty link preview title or description, or an empty document title, was published as is, while checking the
  post said the card would be titled with the site's name. A blank title, description, preview image or alt text now
  counts as not given, so the page's own title or the file's name is used.
- A document linked from a cloud drive, such as a Google Drive or Dropbox download link, was titled after the end
  of the link ("download", "file") on LinkedIn. It is now titled after the file name the download gives.
- `linkedin_edit_post` ignored arguments it doesn't take, such as a visibility, and reported the post as updated.
  It now refuses them, as the tools that publish do: LinkedIn only lets apps change a post's text.
- When LinkedIn shows an error page instead of asking you to approve access, as it does for a redirect URL your
  LinkedIn app doesn't list or a Client ID it doesn't know, it never sends the browser back to the connector, so
  Claude only said the sign-in page was open. A sign-in that is still waiting now says to add the exact redirect URL
  to the app's Auth tab and to check the Client ID, and `claude-linkedin-connector login` says so while it waits.
- Claude no longer tries to post images or documents you attach in the chat, which it can't pass on to the
  connector. It asks you to save the file and give its name (Claude Desktop, Claude Code) or for a link (remote
  server). The usage guide no longer says attachments work.
- A file outside the folders the connector may read now gets the exact value to set **Folders for local files**
  (`LINKEDIN_FILE_DIRS`) to. The setting replaces the default folders rather than adding to them, which the
  message, the docs and the extension's settings now say, so setting it no longer silently stops Downloads,
  Desktop and Pictures from working.
- Turning on **Comments and reactions** or **Post as LinkedIn Pages** without LinkedIn's Community Management API
  made signing in fail with only LinkedIn's terse "not authorized" message (with `&quot;` in it). The error now
  says which setting to turn off or which product to add to your LinkedIn app. A remote server logs
  `linkedin_scope_not_authorized` so its operator knows.
- Commenting, reacting or posting as a Page with a sign-in from before the feature was turned on now starts a new
  sign-in (Claude Desktop, Claude Code) or asks you to reconnect (remote server), instead of failing with
  "LinkedIn denied permission".
- A sign-in that failed no longer hands out its link, which stopped working when it failed.
- A Page post for connections only is refused before anything is uploaded: a Page's posts are always public.
  When LinkedIn won't let you act as a Page, the error now says only its super admins and content admins can,
  instead of telling you to sign in again.
- Signing in again to switch LinkedIn accounts kept the account signed in to linkedin.com in your browser without
  a word. Claude now says so and how to switch: sign out of linkedin.com first.
- When LinkedIn accepts none of the API versions the connector tries, the error no longer only says to set
  `LINKEDIN_API_VERSION`, which the Claude Desktop extension doesn't offer.
- Asking to post, comment or react as a LinkedIn Page when posting as Pages isn't turned on now fails with an
  explanation. Before, the Page was ignored and the post, comment or reaction went out as you. The tools that
  publish now also refuse other arguments they don't know, such as a mistyped one, instead of ignoring them. That
  includes the details of an image, document or link: `alt_text` instead of `altText` used to publish the image
  without its alt text.
- A malformed request to the page the connector opens on your computer while you sign in to LinkedIn no longer
  crashes the connector.
- A link or image URL that redirects to an invalid address, and a `file://` URL that names no file on your computer
  (such as one on a network share), now get an explanation instead of "Unexpected error".
- Stack traces from the npm package can be mapped back to the TypeScript source: its source maps now carry the
  source they point to, which the package doesn't include.
- A file given by name, such as "photo.jpg", is found in the folders the connector may read files from. In Claude
  Desktop it was looked for in `/` instead, and the error suggested allowing `/`, which would have let the
  connector read every file on the computer. If two folders have a file by that name, Claude asks which one you
  mean. A file outside the folders no longer gets a suggestion to allow your home folder or a folder holding it.
- If LinkedIn accepted a post without saying which post it created, the error said LinkedIn had rejected it, so
  Claude could publish it again. It now says the post has probably been published and to check before trying again.
- Several tool calls made while you weren't signed in (at once, or retries) each opened another browser tab with
  the same sign-in page. The page now opens once per sign-in, and again after a minute if you ask Claude to connect your
  account because you closed it.
- Editing or deleting someone else's post, and commenting on or reacting to a post that won't let you, told you to
  check your LinkedIn app and sign in again, which can't help. The error now says why else LinkedIn refuses it, and
  only suggests signing in again when your sign-in lacks the permission the action needs.
- When LinkedIn stopped accepting your sign-in before it expired (for example after you revoked the app's access
  on linkedin.com), the connector still said you were signed in, and signing in again needed `force: true`. In
  Claude Desktop and Claude Code it now forgets the rejected sign-in and opens a new one, as it does when you
  aren't signed in. A token from `LINKEDIN_ACCESS_TOKEN` is never forgotten: the error says to replace it.
- Where the sign-in page can't be opened in a browser, such as in WSL or on a server without `xdg-open`, signing in
  from Claude waited 45 seconds and then said the page was open in your browser. Claude now gives you the link to
  open right away.
- Asking about your connections failed when the newest LinkedIn data export in your Downloads, Desktop or Pictures
  folder had no `Connections.csv`, as when you requested only other data, such as your messages. The same happened when its
  download had been cut off, or when it was too large or not from LinkedIn at all. The connector now reads the newest export
  that has your connections and tells you which newer files are damaged or couldn't be read. When none has them, it names
  the exports it found.
- An image, document or connections export linked from a site that doesn't support TLS 1.3 failed with a line of
  OpenSSL error codes. The error now says that the site doesn't support TLS 1.3, which the connector requires.
- When an expired sign-in couldn't be renewed because of a network failure, a rate limit or a problem at LinkedIn, the
  connector said it had expired and opened LinkedIn's sign-in page. It now reports the failure and keeps the sign-in,
  so trying again later works. This concerns LinkedIn apps that get refresh tokens.
- Without the LinkedIn app's Client ID and Client Secret configured, `status` and `linkedin_auth_status` said to
  sign in, which could only fail. They now say to set the credentials first, and the message names the Claude
  Desktop extension's settings for them as well as the environment variables.
- A remote server turned away browser-based MCP clients, such as the MCP Inspector, when they signed in with a
  client secret: the browser checks first whether it may send the secret to `/token`, and the server didn't answer
  that check, so the browser never sent the request and connecting failed after LinkedIn's sign-in.
- A link preview title longer than 200 characters, or description longer than 300, could be cut in the middle of
  an emoji, which then showed as � at the end of the card on LinkedIn. It is now shortened by whole characters, and so
  are long file names, error messages and the names of apps that connect to a remote server.
- When LinkedIn refused a sign-in without describing why, the message repeated LinkedIn's raw answer after the
  error, as in `invalid_grant: {"error":"invalid_grant"}`. It now gives the error alone, and a rejected Client ID or
  Client Secret is still explained.
- A remote server didn't log `mcp_error` for MCP requests it refused for an unsupported protocol version, or for an
  `Accept` header without `text/event-stream`, although the Monitoring table in the deployment guide lists them.
  They showed only as an `http_request` with status 400 or 406.
- Editing or deleting a post given by a link with an activity ID (`urn:li:activity:…`) blamed that ID for any refusal
  from LinkedIn. When LinkedIn had rejected an expired or revoked sign-in, Claude was told to find the post's embed
  code instead of the connector signing you in again; a rate limit or an outdated API version was reported the same
  way. The sign-in now starts again, and the rate limit and API version are reported as such.
- Reloading LinkedIn's "connected" page while the sign-in was still finishing could report the sign-in as failed,
  in the browser and to Claude, although it had worked. Both now show its actual outcome.
- A remote server whose LinkedIn app doesn't have the OpenID Connect product counted every connection's `/mcp`
  requests against one shared `RATE_LIMIT_MCP`, so one busy user could get everyone else turned away with `429`.
  Without a member ID, each connection now has its own limit.
- A link preview lost a title or description containing `>` or `<`, such as "Profit > loss", and a page whose preview
  title was only whitespace got its site's name as the title instead of the page's own.
- Apostrophes, dashes and quotes that older pages write as `&#146;`, `&#150;` and the like vanished from link previews.
- Links redirecting to an address with letters such as "ł" or "é" could fail to load, and a document whose download
  link gives such a file name was titled with garbled letters, when the site sends them unencoded.
- A stray quotation mark in an unquoted cell of a `Connections.csv` hid the connections listed after it.
- Cancelling a post, edit or comment while the connector was still loading or uploading its attachments, or looking up
  your account, didn't stop it: it was published anyway. Now nothing is sent after you cancel; a request LinkedIn
  already has is left to finish.
- Signing out while the connector was renewing an expired sign-in brought the sign-in back.
- Calls made at the same time with an expired sign-in each renewed it with LinkedIn, all but the first with a refresh
  token that had just been used. It is now renewed once.
- Posts published at the same time from two Claude windows or apps weren't all remembered.
- A damaged `posts.json` was overwritten by the next post. It is now kept next to the new one, as
  `posts.json.unreadable-<time>`.
- A malformed `Connections.csv` with many quotes in one field could keep the connector busy for minutes, on a remote
  server for everyone.
- When Claude filtered your connections or posts by something the connector can't filter by, the filter was ignored and
  everything came back as if it matched. Claude is now told, so it can ask in another way.
- Searching your connections missed people and companies whose names are typed differently from the export: "O'Brien"
  now finds O’Brien, "L'Oreal" finds L’Oréal, "Coca Cola" finds Coca-Cola, "Ann Smith" finds Ann Marie Smith,
  "gudmundur" finds Guðmundur, and names and jobs written in styled letters, such as "𝐉𝐨𝐡𝐧 𝐒𝐦𝐢𝐭𝐡", are found too.
  Counts per company no longer list such spellings separately.
- Searching for a Chinese, Japanese or Thai word found it only at the start of a name, as those languages don't put
  spaces between words: "東京電力" now finds 株式会社東京電力.
- A `Connections.csv` downloaded again, which browsers save as `Connections (1).csv`, wasn't found, so Claude searched
  the older file without saying so.
- A macOS screenshot couldn't be posted by its name or path: the name has a special space before "AM" or "PM" that
  can't be typed. The same goes for typographic apostrophes and accents stored in another form.
- A post, edit or comment with nothing but spaces was sent to LinkedIn; an edit replaced the post's text with nothing.
- When a page's preview image couldn't be loaded, checking a post said the page has none in a usable format. It now
  gives the actual reason.
- An empty file name no longer results in "… is not a file" about the folder the connector runs in, and an empty file is
  reported as such.
- Signing in failed with "Port 8723 is already in use" when an earlier sign-in was left unfinished and the computer had
  slept since.
- After you turned on comments or Pages, renewing an expired sign-in could make the connector believe LinkedIn had
  granted the new permission. Comments, reactions or posts as a Page then failed instead of asking you to sign in again.
- A link's preview card could show an old title, description or image that the page only has in an HTML comment.
- The remote server's log left out requests whose client disconnected before the answer was complete, such as a tool
  call that took longer than Claude waits. They are now logged as `aborted`.
- The consent and sign-in pages fit on a phone: long application names and addresses no longer run off the screen, and
  the buttons keep their shape.
- Checking a post before you approve it warns when the page it links to can't be read, as when the link is mistyped, also
  if Claude wrote the title of the link preview itself. Before, nothing said so then. (With a title, description and image
  of your own, the page isn't loaded.)
- Pressing Ctrl+C during setup for Claude Code no longer prints a stack trace, but says that nothing was changed.
- Switching LinkedIn accounts while Claude was still looking up your profile could store the previous account's member
  ID with the new sign-in, so that every post failed until you signed in again.
- `LINKEDIN_TOKEN_FILE`, `LINKEDIN_CLIENT_SECRET_FILE` and the server's other `_FILE` settings may start with `~` for
  your home folder, as `LINKEDIN_FILE_DIRS` could. Before, a folder named `~` was created or looked for. If your token
  file was in such a folder, sign in again.
- When LinkedIn's rate limit is reached and it names a time to try again, the message gives that time as it is, not
  with an "s" for seconds after it.
- Given a link to a comment, Claude would delete, edit, comment on or react to the whole post the comment is on. It now says
  that it can't do that to a comment.
- Some links to posts led to the wrong post, which Claude would then have commented on or reacted to: those whose text has
  a number that looks like a post's ID, as in "market share 2026010112".
- Closing Claude while a post was being published made the connector forget it. It now waits for LinkedIn's answer first.
- On a computer whose Downloads, Desktop and Pictures folders have other names, such as Pobrane, or are somewhere else,
  Claude couldn't read files from them unless you allowed them yourself.
- Remote server: when LinkedIn stops accepting a connection, Claude now asks you to reconnect, instead of failing with every
  request until you do so yourself.
- When a folder set for local files doesn't exist, for example because of a typo, Claude now says so instead of only
  that it can't find the file.
- Signing out with `LINKEDIN_ACCESS_TOKEN` set only said that there was no stored token, although the connector stayed
  connected. It now says so, and how to sign out.
- A short `lnkd.in` link to a post gets a message saying which link or code to use instead, rather than being asked for
  the post's URL.
- A document posted from a link such as `…/reports%2F2026%2FQ3%20results.pdf` was titled "reports/2026/Q3 results". It is
  now "Q3 results".
- When Claude Code refused the new settings, running `setup` again lost the old ones, the Client Secret included. They are
  now put back, and if that fails, setup says what to do.
- Remote server: MCP clients that run in a browser can read why `/register` or `/token` turned them down when they sent
  too many requests or invalid JSON.
- Searching connections between two dates given the wrong way round says so, instead of finding nothing.
- When your computer didn't let the connector look in a folder, as macOS does after **Don't Allow** for Downloads or
  Desktop, Claude said there was no LinkedIn data export, and to request a new one. It now says which folder it couldn't
  look in and where to allow it. The same goes for a file it may not open, which gave an "Unexpected error".
- When the connection broke halfway through LinkedIn's answer, or a proxy or Wi-Fi sign-in page answered instead, Claude
  only showed an "Unexpected error". The connector now asks LinkedIn again when the connection breaks, and otherwise says
  what may be wrong.

### Security

- Anyone could stop a remote server, without signing in, by sending its sign-in endpoints a crafted compressed
  request body: body-parser 2.3.0, which reads request bodies, could fail on one with an uncaught exception
  ([GHSA-27r3-jxmh-p828](https://github.com/advisories/GHSA-27r3-jxmh-p828)). The server now uses body-parser 2.4.0,
  and its sign-in endpoints refuse compressed bodies, which browsers and OAuth clients don't send.
- A remote server's `tool_call` log entries no longer include the error message, which could quote what was passed
  to the tool, such as an image URL whose query string holds a signature. They now name the kind of error, with
  LinkedIn's HTTP status and error code when LinkedIn refused the call.
- `linkedin_read_connections` told Claude it never reaches beyond LinkedIn, but it downloads the export when given a
  link to it. It now says it does (MCP's open-world hint), as `linkedin_preview_post` does, so Claude apps can
  treat it like the other tools that fetch links.
- The connector now ships newer versions of `hono` and `@hono/node-server`, with fixes for known vulnerabilities of
  moderate severity.
- Images, documents, link previews and client metadata documents are no longer fetched from IPv4-translated IPv6
  addresses (`::ffff:0:a.b.c.d`) or the rest of the reserved `::/8` block, which a network translating IPv6 to IPv4
  could route to a private or loopback address.
- The Docker image now runs Node.js 24.24.0 instead of 24.22.0. That takes in three Node.js security releases (24.22.1,
  24.22.3 and 24.24.0), with fixes to TLS, HTTP, HTTP/2, DNS and brotli decompression, and newer OpenSSL and root
  certificates.
- On Windows, asking to post a file on a network share, such as `\\server\share\photo.png`, made the computer connect to
  that server before the connector refused it. Someone who got Claude to read such a path could have received your
  Windows sign-in in hashed form. Shares outside the folders you allow are now refused without contacting them.
- A crafted `Connections.csv`, or a small zip archive holding one, such as one behind a link, could use up the
  connector's memory, which stopped a remote server for everyone. It is now read line by line, and a file with more than
  100,000 connections is refused.
- `LINKEDIN_API_BASE_URL` and `LINKEDIN_OAUTH_BASE_URL`, meant for tests, must be `https` addresses, or `http` on this
  computer: your LinkedIn token and the Client Secret are sent there.
- Deleting a post with an argument the connector doesn't know, such as a dry run, is refused instead of deleting it anyway.
- When a link given to the connector answered with a redirect or an error, the rest of the answer was still downloaded
  until the time limit, whatever its size. On a remote server, anyone could cause this without signing in. The connector
  now hangs up at once.

## [0.3.0] - 2026-10-18

### Added

- The connector is published to npm: `npm install -g claude-linkedin-connector` installs the
  `claude-linkedin-connector` command without cloning the repository.
- Signing in no longer needs a round trip through the chat. In Claude Desktop and Claude Code the connector opens
  LinkedIn's sign-in page in your browser and notices when you've approved, so you don't have to tell Claude
  you're done. Asking for something that needs LinkedIn before signing in starts the sign-in too. If the page
  can't be opened, for example over SSH, Claude gives you the link as before.
- `linkedin_read_connections` reads the zip archive LinkedIn emails you, so there's nothing to unzip. In local
  mode it also finds the newest export in your Downloads, Desktop and Pictures folders by itself, so "who do I
  know at Acme?" works without a file path.
- Comments, reactions and Page posting are now switched on with yes/no settings instead of LinkedIn scope names:
  **Comments and reactions** and **Post as LinkedIn Pages** in the Claude Desktop extension, `--comments` and
  `--pages` for `npm run setup`, or `LINKEDIN_COMMENTS=true` and `LINKEDIN_PAGES=true`. `LINKEDIN_SCOPES` still
  works. If you had added scopes in the extension's old **Scopes** setting, tick the matching boxes instead.

- `linkedin_list_posts` (local mode) lists the last 100 posts published from Claude on this computer, with their
  text. LinkedIn doesn't let apps read your posts, so until now a post from an earlier conversation could only
  be edited or deleted with a link you had kept, and fixing a typo meant pasting the whole text back. Now "fix
  the typo in my post about the launch" works in any conversation. The posts are kept in `posts.json` next to the
  sign-in token; delete it to make the connector forget them.
- `linkedin_preview_post` checks a post without publishing it, and Claude uses it before asking for your
  approval: it loads the images or document, so a wrong path or format shows up before you approve rather than
  after, shows the link preview card a link will get, and warns when the card would have no title or image, or
  when the text has Markdown or `@mentions` that LinkedIn would show literally.
- Each release publishes a Docker image of the remote server for amd64 and arm64 at
  `ghcr.io/adamw7/claude-linkedin-connector`, with an SBOM and build provenance. The image has a health check,
  runs as the unprivileged user 1000 (so Kubernetes' `runAsNonRoot` accepts it) and works with a read-only root
  file system.
- A [deployment guide](docs/deployment.md) for the remote server: a production checklist, a Docker Compose setup
  with automatic HTTPS in `deploy/`, a Kubernetes example, secret rotation, the log events and what to alert on.
- `SERVER_SECRET_PREVIOUS` rotates `SERVER_SECRET` without disconnecting anyone: tokens and client registrations
  issued with the previous secret keep working while it is set.
- `LINKEDIN_CLIENT_SECRET_FILE`, `SERVER_SECRET_FILE` and `SERVER_SECRET_PREVIOUS_FILE` read those secrets from a
  file, as Docker and Kubernetes secrets are mounted.
- Every remote server response carries an `X-Request-Id` (the proxy's, if it sends one), which is also logged
  with the request, its tool calls and server errors.
- [`SECURITY.md`](SECURITY.md) explains how to report vulnerabilities privately.

### Changed

- When an image or document isn't a format LinkedIn accepts, the error says what it is and what to do: convert
  an iPhone HEIC photo, a WebP, AVIF, TIFF, BMP or SVG image to JPEG or PNG; export a Keynote, Pages, Numbers,
  OpenDocument or Excel file as PDF; extract the file from a zip archive; attach a PDF as the document rather
  than an image (and vice versa). Videos are named as such, and a link that leads to a web page rather than the
  file (such as a cloud drive share link) is explained instead of reported as "not a JPEG, PNG or GIF image".
  A long path in these errors keeps its file name instead of being cut off before it.
- The remote server refuses to start without `SERVER_SECRET` unless `PUBLIC_URL` is localhost. The random secret
  it used instead changed with every restart and differed between replicas, so connections broke seemingly at
  random.
- Document posts are titled after the file name without its extension ("Q3 results", not "Q3 results.pdf")
  unless a title is given.
- The CLI refuses options a command doesn't take instead of ignoring them, and `status` exits with 1 when the
  sign-in predates scopes added to `LINKEDIN_SCOPES`.

### Fixed

- A post with a large document, or one LinkedIn was slow to process, could still be published after Claude had
  stopped waiting and reported a failure, so asking again posted it twice. The connector now stops waiting for
  LinkedIn to process uploads 45 seconds after the post was asked for, and if a post still times out, Claude
  checks whether it went out (with `linkedin_list_posts` in local mode, otherwise by asking you) before trying
  again.
- `/healthz` answers whatever the `Host` header. With `ALLOWED_HOSTS` set, load balancer and Kubernetes health
  checks, which use the server's IP address, got `403` and took the server out of service.
- Behind a proxy or load balancer that keeps idle connections longer than 5 seconds (AWS load balancers keep them
  for 60), some requests failed with `502`: the server closed idle connections after Node.js's default 5 seconds,
  just as the proxy reused them. It now keeps them for `KEEP_ALIVE_TIMEOUT` seconds, 65 by default.
- `--help` after a command shows the help instead of running the command: `logout --help` deleted the stored
  token, and `login --help` started a sign-in.
- After adding scopes to `LINKEDIN_SCOPES` (e.g. for comments), `linkedin_login` and re-running `npm run setup`
  sign in again to grant them, instead of reporting that you are already signed in. `linkedin_auth_status`
  lists them as `missingScopes`.
- When a browser sign-in fails (for example with a mistyped Client Secret), the tools tell Claude why, instead
  of only that you aren't signed in, and `invalid_client` errors say which settings to check.
- `npm run setup` notices options npm kept for itself because `--` was left out (`npm run setup --scope local`
  set up user scope), explains mistyped options instead of printing a stack trace, and says what to do when
  signing in fails.
- On Windows, local files are also read from the Desktop and Pictures folders OneDrive keeps, where
  screenshots land when OneDrive backs up those folders.
- Starting the server from a terminal says it is waiting for Claude instead of printing nothing.
- Editing or deleting a post by an activity URN, which links copied from linkedin.com often contain, explains
  how to get the post's own URN; the tools also accept the post's embed code.
- Post URLs of the form `linkedin.com/posts/…-ugcPost-<id>-…` are recognized by the edit, delete,
  comment and react tools.
- Media and `Connections.csv` URLs whose file name has a `%` that isn't an escape (e.g. `100%.png`)
  no longer fail with "URI malformed".
- `data:` URIs whose media type carries parameters (e.g. `data:text/csv;charset=utf-8;base64,…`) are
  accepted.
- Two `linkedin_login` calls at once share one sign-in instead of the second failing with "port already
  in use".
- `PUBLIC_URL=http://[::1]:<port>` is accepted for local testing, like `localhost` and `127.0.0.1`.

### Security

- The connector only connects over TLS 1.3 or newer, for LinkedIn and for the links, images and documents it
  fetches. A website that only supports older TLS versions can no longer be used for link previews or as a
  source of images and documents. The Docker Compose setup in `deploy/` now accepts TLS 1.3 only too, and the
  [deployment guide](docs/deployment.md) explains how to do the same with other proxies.
- In local mode, tools only read local files from `~/Downloads`, `~/Desktop`, `~/Pictures` and the working
  directory (unless it contains the home directory), or the folders listed in the new `LINKEDIN_FILE_DIRS`.
  Before, a prompt injection could get Claude to post any PDF, Office document or image on the computer.
- Fetching link previews and media also refuses the local-use NAT64 prefix `64:ff9b:1::/48`.
- The `mcpb` CLI used to build and validate releases is a locked dev dependency instead of whatever
  `npx @anthropic-ai/mcpb@2` resolved to.
- The remote server only reads request bodies after checking the bearer token (for `/mcp`) or the rate limit
  (OAuth endpoints, now capped at 64 KB). Before, anyone could make it buffer and parse 30 MB per request
  without signing in.
- Link preview parsing runs in linear time. A crafted page (e.g. one huge `<meta …>` tag) could block the
  server for minutes when someone shared a link to it.
- `LINKEDIN_ALLOWED_MEMBERS` matches emails only when LinkedIn reports them verified, and is checked on every
  request, so removing a member cuts off their existing tokens.

## [0.1.0] - 2026-10-17

First release.

### Added

- MCP tools to read your LinkedIn profile, publish posts (text, link previews, 1–20 images, or a
  PDF/PPT(X)/DOC(X) document), edit a post's text and delete posts.
- Commenting, reacting and posting as a LinkedIn Page, offered when the Community Management API
  scopes (`w_member_social_feed`, `w_organization_social`) are configured.
- Local `stdio` mode for Claude Desktop and Claude Code, with browser sign-in and per-user token
  storage, plus `login`, `logout` and `status` CLI commands.
- Remote `http` mode for Claude custom connectors: a stateless OAuth 2.1 authorization server with
  dynamic client registration, PKCE and LinkedIn tokens encrypted inside the issued access tokens.
- Claude Desktop extension (`.mcpb`) and a Dockerfile for the remote server.
- Escaping of LinkedIn's markup characters, link preview generation, content-checked media uploads
  and automatic fallback when LinkedIn retires an API version.
- `linkedin_read_connections` reads the `Connections.csv` from LinkedIn's data export (LinkedIn's API doesn't
  offer connections) and returns your connections newest first, filtered by text, company or connection
  date and paged. It matches regardless of case and accents ("Lodz" finds "Łódź"), filters by several
  companies at once, and can count connections per company. It needs no LinkedIn sign-in.
- `npm run setup` sets the connector up in Claude Code in one command: it builds, registers the server
  with `claude mcp add` and signs you in to LinkedIn.
- For the remote server: `LINKEDIN_ALLOWED_MEMBERS` lists the LinkedIn accounts allowed to connect (`*`
  for anyone; required unless `PUBLIC_URL` is localhost); structured JSON logs on stderr, with an audit
  entry for every tool call and no tokens, codes or post text; rate limits (`RATE_LIMIT_OAUTH` per client
  IP, `RATE_LIMIT_MCP` per connected account, `TRUST_PROXY` to see client IPs behind a proxy); and a
  graceful shutdown that lets in-flight requests finish for up to `SHUTDOWN_TIMEOUT` seconds.

[Unreleased]: https://github.com/adamw7/claude-linkedin-connector/compare/v0.9.0...HEAD
[0.9.0]: https://github.com/adamw7/claude-linkedin-connector/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/adamw7/claude-linkedin-connector/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/adamw7/claude-linkedin-connector/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/adamw7/claude-linkedin-connector/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/adamw7/claude-linkedin-connector/compare/v0.3.0...v0.5.0
[0.3.0]: https://github.com/adamw7/claude-linkedin-connector/compare/983de34f2542bcce351f8f4b14c935bdcb9d756f...v0.3.0
[0.1.0]: https://github.com/adamw7/claude-linkedin-connector/tree/983de34f2542bcce351f8f4b14c935bdcb9d756f

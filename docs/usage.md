# Using the LinkedIn connector

From installing the connector to everyday requests. Except with Claude Code, whose `setup` walks you through it,
create a LinkedIn app first, as described in the [quick start](../README.md#quick-start). The screenshots use Claude
Code, but the requests work the same in Claude Desktop and Claude on the web.

- Getting started: [install](#1-install-it), [sign in](#2-sign-in-to-linkedin), [ask Claude](#3-ask-claude)
- [What to expect when posting](#what-to-expect-when-posting): [approval](#approving-a-post), [text and
  tags](#text-links-and-tags), [attachments](#attachments), [files](#files-claude-can-use),
  [changing a post later](#changing-a-post-later), [finding older posts](#find-your-older-posts), [comments and
  Pages](#comments-and-pages), [how your posts did](#how-your-posts-did)
- [Your profile](#work-on-your-profile)
- [Your connections](#your-connections): [getting the export](#get-your-data-export), [searching it](#search-your-connections)

## 1. Install it

For Claude Code, run `npx claude-linkedin-connector@latest setup`. It

1. asks for your app's Client ID and Client Secret, with the steps to create the app if you haven't yet (press Enter to
   open LinkedIn's page for it and copy the redirect URL),
2. offers to add a [skill](#fewer-steps-with-a-skill) that teaches Claude to use it with fewer steps,
3. registers the connector with Claude Code, and
4. signs you in to LinkedIn in your browser.

If LinkedIn refuses the Client ID or Client Secret, setup asks for them again. If signing in fails otherwise, or LinkedIn
shows an error and you press Ctrl+C, it lets you try again or correct them, without starting over.

`claude mcp list` then shows the connector as connected, if you run it in a folder you have opened in Claude Code before
(in others, it says `Not checked`):

![Output of npx claude-linkedin-connector@latest setup, from asking for the Client ID to signing in and what to ask Claude first, then claude mcp list showing the linkedin server connected](images/setup.png)

*Drawn from a real run, shortened, with a stand-in for LinkedIn.*

In Claude Desktop, [download the extension](https://github.com/adamw7/claude-linkedin-connector/releases/latest/download/claude-linkedin-connector.mcpb)
and double-click it instead. For Claude on the web
or mobile, see [Remote server](../README.md#remote-server). To update or remove it later, see
[Updating and uninstalling](../README.md#updating-and-uninstalling).

## 2. Sign in to LinkedIn

If `setup` has signed you in already, go on to [step 3](#3-ask-claude). Otherwise, ask Claude:

> Connect my LinkedIn account

LinkedIn's sign-in page opens in your browser (if it doesn't, Claude gives you the link; if you closed it by mistake, ask
again after a minute and it opens anew). Approve access, and the browser lands on this page:

![Browser page reading "Connected to LinkedIn as Ada Lovelace. You can close this tab and return to Claude."](images/signed-in.png)

Claude notices by itself and carries on. Asking for something that needs LinkedIn before signing in starts the same
sign-in, and Claude goes on with what you asked for once you have approved access. "Am I connected to LinkedIn?" shows who
you're signed in as and when the sign-in expires (after 60 days). LinkedIn signs in whoever is signed in to linkedin.com in
your browser, so to switch accounts, sign out there first, then ask Claude to sign you in again.

If you use Claude Code on another computer over SSH, run `ssh -L 8723:localhost:8723 <server>` on your own computer first and
leave it open: LinkedIn sends your browser back to `localhost`, which this connects to the connector.

With a remote server, clicking **Connect** in Claude's connector settings first shows the connector's own consent
screen, listing what Claude will be able to do, then sends you to LinkedIn:

![Consent screen titled "Connect LinkedIn to Claude", listing the permissions, with Cancel and Continue to LinkedIn buttons](images/consent.png)

## 3. Ask Claude

Talk to Claude normally; it picks the right tool. For example, with your [data export](#your-connections) saved in
your Downloads folder, zipped or not:

![Claude Code calling linkedin_read_connections for two companies and listing the five matching connections](images/claude-code-connections.png)

*Drawn from a real Claude Code session with the connector, using a sample `Connections.csv` with made-up people.*

More things to try:

| Ask | Tool used |
|---|---|
| "What's my LinkedIn profile?" | `linkedin_get_profile` |
| "Suggest a better headline and summary for my LinkedIn profile." (local mode, with your [data export](#work-on-your-profile)) | `linkedin_read_exported_profile` |
| "How many of my connections work at each company? Top 10." | `linkedin_read_connections` |
| "Who did I connect with this year?" | `linkedin_read_connections` |
| "Draft a LinkedIn post announcing our 2.0 release, then publish it once I approve." | `linkedin_create_post` |
| "Share https://example.com/blog/launch on LinkedIn with a two-line intro." | `linkedin_create_post` (link preview) |
| "Post these three photos with the caption …" | `linkedin_create_post` (images) |
| "Publish slides.pdf as a LinkedIn carousel titled 'Q3 results'." | `linkedin_create_post` (document) |
| "Post demo.mp4 with a line about the new release." / "… with demo.srt as captions and cover.png as the thumbnail." | `linkedin_create_post` (video) |
| "Ask my network in a poll whether they prefer tabs or spaces, open for three days." | `linkedin_create_post` (poll) |
| "Repost <post URL> and say why it matters to us." | `linkedin_create_post` (repost) |
| "Post this, but don't let anyone repost it." | `linkedin_create_post` |
| "Fix the typo in the post you just published." / "Undo that edit." | `linkedin_edit_post` |
| "Delete that post." | `linkedin_delete_post` |
| "Which marketing directors do I know?" | `linkedin_read_connections` |
| "What have I posted on LinkedIn this month?" / "Find my old post about remote work." (local mode) | `linkedin_list_posts` |
| "In my post about the 2.0 release, change 'Tuesday' to 'Wednesday'." (local mode, any conversation) | `linkedin_list_posts`, then `linkedin_edit_post` |
| "Comment 'Congratulations!' on <post URL>" / "Like <post URL>" | `linkedin_comment_on_post` / `linkedin_react_to_post` (need extra LinkedIn access) |
| "Reply 'Thanks, see you there!' to <comment link>" / "Fix the typo in that comment." | `linkedin_comment_on_post` / `linkedin_edit_comment` (need extra LinkedIn access) |
| "Delete that comment." / "Take back my like on <post URL>" | `linkedin_delete_comment` / `linkedin_remove_reaction` (need extra LinkedIn access) |
| "What did I comment about hiring this year?" (local mode) | `linkedin_list_comments` |
| "How did my last post do?" / "How many people saw my posts in November?" / "How did reactions to my posts develop last month, day by day?" | `linkedin_get_post_statistics` (needs extra LinkedIn access) |
| "How did Acme's posts do last week?" | `linkedin_list_pages`, then `linkedin_get_post_statistics` (need extra LinkedIn access) |
| "Post this as Acme." | `linkedin_list_pages`, then `linkedin_create_post` (need extra LinkedIn access) |
| "Sign me out of LinkedIn." | `linkedin_logout` |

### Fewer steps with a skill

The [`use-linkedin` skill](../.claude/skills/use-linkedin/SKILL.md) teaches Claude the shortest way to do each of these: which
tools to call and which to skip, how to search thousands of connections without reading them all, and when trying again would
publish something twice. The connector works without it. To add it:

- **Claude Code:** `setup` asks whether to add it. If it is set up already, run
  `npx claude-linkedin-connector@latest setup --yes --skill`. It goes to `~/.claude/skills/use-linkedin/SKILL.md`, and `setup` updates
  it along with the connector, unless you change the file. `--no-skill` removes it again.
- **Claude Desktop, web and mobile:** save it as `SKILL.md` in a folder named `use-linkedin`, zip the folder and
  [upload it as a skill](https://support.claude.com/en/articles/12512180-use-skills-in-claude).

## What to expect when posting

In short: you approve everything before it goes out, posts are plain text and visible to anyone unless you say otherwise,
and only their text can be changed afterwards.

### Approving a post

- **You approve every post, once.** Say what you want published, edited, commented, reacted to or deleted, and the
  connector asks for your OK with the exact text, the attached files by their own names, the description on a link's preview
  card and how Claude describes images to screen readers. It does nothing unless you accept, whatever a page Claude read told
  it to do. If you don't accept, tell Claude what to change. To go over the text before that, ask for a draft.
- **When you publish, comment or react, it says as whom**: you, by name, or a Page, with a link to it, so that you can check it is the
  right one. With **List my LinkedIn Pages** [turned on](../README.md#tools), it has the Page's name too, if LinkedIn tells it.
- **The question can be too long for the app**, which shows 4,000 characters: a post can have 3,000, and each image a description
  of up to 4,000. It then starts with how many are missing at its end. To check those first, decline and ask Claude for them,
  then have it try again.
- **Claude also asks you to allow each tool call**, unless you've allowed it permanently. Once you have seen the
  connector's own question in the app you use, you can do that for its tools there: the connector still asks each time.
- **Some apps can't show that question**, among them those that connect to a remote server with an MCP version before
  2026. There, the connector refuses until Claude passes on a code that stands for exactly this text and these files, and
  tells Claude to do so only after your OK. Only the connector can make that code, so a page Claude read can't come with one.
  That way nothing else than what Claude checked gets published, but the connector has to take Claude's word that you
  approved. So don't permanently allow the tools that publish in such an app, and look at what Claude is about to send.
- **In a script, nobody can answer that question.** Claude Code closes it by itself when it runs as `claude -p`, so nothing is
  published, edited or deleted, and Claude says why. To let one script do that, start it with the question turned off, which
  leaves it on everywhere else: `LINKEDIN_ASK_APPROVAL=false claude -p "…"`. Nobody is asked then, and Claude goes ahead with
  what the script tells it to, so don't have it read pages, files or messages from others in the same run.
- **Claude checks a post with a link or an attachment first**, without publishing it: it loads the images, document or
  video, so a wrong path or format shows up before you approve, and tells you what the link preview card will show.
- **To leave asking to Claude alone**, turn off **Ask before publishing** in the Claude Desktop extension's settings, or
  run `npx claude-linkedin-connector@latest setup --yes --no-ask-approval` for Claude Code (`--ask-approval` turns it on
  again). Elsewhere, set `LINKEDIN_ASK_APPROVAL=false`.

### Text, links and tags

- **Posts are public unless you say otherwise.** Ask for one "only for my connections" to limit who sees it. The audience
  can't be changed later.
- **Others can repost your posts unless you say otherwise.** That can't be changed later either.
- **Posts go out as soon as you approve them**: LinkedIn's API can't schedule them or save drafts. To publish later, ask
  Claude for the final text, paste it into LinkedIn's own post editor and use the clock icon there.
- **Write plain text.** LinkedIn doesn't render Markdown. Line breaks, emoji and `#hashtags` work, and the connector
  escapes characters such as `( ) * _` so LinkedIn doesn't cut the post short. If the text has Markdown or an `@Name` all
  the same, the question whether to publish says so.
- **A post can have up to 3,000 characters** and a comment 1,250. For a longer draft, the connector tells Claude how much
  to cut.
- **A link needs a link preview to get a card.** A link in the text alone gets none, so Claude tells you when a post has
  one without a preview. If the page has no usable title or image, give your own ("use cover.png from my Downloads as the
  preview image").
- **To tag a company**, tell Claude the name of its LinkedIn Page, exactly as the Page writes it, and its ID; if the name
  doesn't match, LinkedIn shows it as plain text. For the ID, click the number of employees on the company's Page: the
  address of the search it opens has it after `currentCompany`.
- **People can't be tagged**, nor can anyone in a comment: `@Name` stays plain text.

### Attachments

A post takes one kind of attachment:

| Attachment | Limits |
|---|---|
| Link preview | One link, with its page's title, description and image, or your own |
| Images | 1 to 20 in JPEG, PNG or GIF, up to 20 MB each (with a remote server, 100 MB together). Claude warns you of images with more than 36 megapixels, which LinkedIn may refuse |
| Document | One PDF, Word or PowerPoint file, up to 100 MB and 300 pages, without a password. LinkedIn shows it as a carousel |
| Video | One MP4 of up to 200 MB (100 MB with a remote server), between 3 seconds and 30 minutes long; with captions as an SRT file and your own thumbnail, if you like |
| Poll | A question of up to 140 characters and 2 to 4 options of up to 30, open for 1, 3, 7 or 14 days (a week unless you say otherwise) |
| Repost | Someone's post, with your text above it |

- **Convert other formats first**: iPhone photos (HEIC) and WebP images to JPEG or PNG, Keynote and Pages files to PDF, MOV
  and other videos to MP4.
- **Captions can only be in English**, as LinkedIn takes them in no other language. If LinkedIn can't process them, the video is
  published without.
- **Large videos can take too long.** Above 50 MB, Claude may stop waiting for the upload on a slow connection, and the
  post may then not go out. LinkedIn may still be processing the video when Claude says the post is published.
- **To repost a post**, give Claude its embed code (**Embed this post** in the post's menu): LinkedIn may refuse links
  copied from linkedin.com. It also refuses posts whose author turned off reposts.

### Files Claude can use

- **Give files by name or link, not as chat attachments**: Claude sees what's in those, but can't pass the file on.
  In local mode, save the file and tell Claude its name; the connector asks for the full path if two folders have a
  file by that name, and lists similar names if none has. With a remote server, give a link to the file itself.
- **Local files are only read from** your Downloads, Desktop and Pictures folders and the folder the connector runs in, so
  a page or document Claude reads can't get it to post other files from your computer. Those folders count whatever your
  system calls them, such as Pobrane or Téléchargements, and so do the ones OneDrive keeps on Windows.
- **To allow other folders**, set **Folders for local files** in the Claude Desktop extension's settings, or run
  `npx claude-linkedin-connector@latest setup --yes --file-dirs <folders>` for Claude Code (`LINKEDIN_FILE_DIRS`). They
  replace the usual ones, so list those too to keep them. For a file outside them, the error message gives the value to
  use. On Windows, files on a network share (`\\server\share`) need their folder allowed this way too.
- **A Mac also asks** whether the app Claude runs in may use Downloads or Desktop. If you didn't allow it, turn the folder
  on under **System Settings → Privacy & Security → Files & Folders**.

### Changing a post later

- **Only the text can be changed.** For another audience or attachment, the post has to be deleted and published again,
  which loses its comments and reactions. LinkedIn doesn't let anyone change a poll once it is published.
- **Claude gets the post's URL back**, so you can say "edit that post" or "delete it" right afterwards. For a post
  published from Claude on your computer, the question whether to edit it lists the words that change, unless there are
  many. Claude also gets the text it had before you edited or deleted it, so you can say "undo that edit" or post it again.
- **In local mode, Claude finds your earlier posts from any conversation.** The connector remembers the last 100 it
  published, with their text, so you can name one by its words or date. It also remembers for 30 days which posts LinkedIn
  never confirmed, as after a timeout. Those may be on LinkedIn or not, so look there before you have Claude post one again.
- **Claude can't read your feed or other past posts on LinkedIn**, which only lets partner apps. In local mode, it finds them
  in [your data export](#find-your-older-posts). Without one, or in remote mode, give Claude the URL you got from it when the
  post was published, or the code from the post's **Embed this post** menu item. A link copied from linkedin.com often won't
  work.

### Find your older posts

In local mode, Claude also finds posts you didn't publish with the connector, once you have downloaded them from LinkedIn:

1. On LinkedIn, open **Settings → Data privacy →
   [Get a copy of your data](https://www.linkedin.com/mypreferences/d/download-my-data)** and choose the larger archive. The quick
   one, with only the connections, has no posts. LinkedIn takes up to a day or so to send it.
2. Save the zip archive in your Downloads folder. There is no need to unpack it, and it has [your connections](#your-connections) too.
3. Ask, for example "Which posts did I write about hiring last year?" or "Find my post about the 2.0 release and fix the typo in it."

Claude finds a post by the start of its words, ignoring case and accents: "hir" finds hiring, and "AI" doesn't find "said".

The export is a snapshot: posts published elsewhere after you requested it are missing, and those you edited or deleted on
linkedin.com since are in it as they were. As an edit replaces the whole text, check on LinkedIn what a post says now before you
have Claude change it. What you change or delete with Claude, the connector remembers.

### Comments and Pages

Both have to be [turned on](../README.md#tools) and need extra access from LinkedIn.

- **To reply to a comment**, give Claude its link: **Copy link to comment** in the comment's menu on linkedin.com. LinkedIn has one
  level of replies, so a reply to a reply goes under the comment that one answers.
- **Claude can change and delete your own comments.** In local mode, it remembers the last 100 it made or changed, with their text: the
  question whether to edit one lists the words that change, and you can say "undo that edit" or post a deleted one again.
- **It can't read others' comments**, which LinkedIn only lets partner apps, nor react to one: asked to, it says so instead of
  reacting to the post the comment is on. In local mode, it finds your own, from any conversation, and with the larger
  [data export](#find-your-older-posts) in your Downloads folder also those you didn't make with it. If the export only says which
  post a comment is on, Claude needs the comment's link to change it.
- **Posting as a Page** works for Pages you're a super admin or content admin of. With **List my LinkedIn Pages** turned on, just
  name the Page. Otherwise give the address of its admin view, `linkedin.com/company/<ID>/admin/`: its public address usually has
  a name instead of the number LinkedIn needs. A Page's posts are always public.

### How your posts did

With **Post statistics** [turned on](../README.md#tools), Claude can tell you how often one of your posts, or all of them, were
shown, to how many members, and how many reactions, comments, reposts, saves, link clicks and new followers they got, in all,
within a period or, for up to 92 days at once, day by day. If LinkedIn refuses one of these numbers, you get the others.

- **Not everything is counted by day**: LinkedIn leaves out members reached, link clicks, new followers and profile views, and for a
  single post its impressions too.
- **For a Page's posts**, turn on **List my LinkedIn Pages** instead, or both. You have to be the Page's super admin. LinkedIn counts the
  past 12 months only, clicks of any kind instead of link clicks, a single post only in all, and members reached not for a period, but by day.
  Nobody else's posts have statistics.
- **They lag behind** and can differ a little from what linkedin.com shows, as LinkedIn doesn't count them live for apps.
- **LinkedIn allows some apps only 100 requests a day**, until it has reviewed them, and every number of your own posts takes one, for a
  Page all of them together. Comparing many posts can use them up; they start anew at midnight UTC.

## Work on your profile

LinkedIn's API gives apps only your name, email address and photo. In local mode, Claude reads the rest from your data export: headline,
summary, positions, education, skills, certifications, languages, projects, courses, honors, publications, patents, organizations and
volunteering. Get the larger archive as for [your older posts](#find-your-older-posts), save it in your Downloads folder and ask, for
example "Suggest a better headline for my LinkedIn profile" or "Which of my skills are missing for this job ad?"

Claude can't change your profile: it gives you the text to paste. The export also has your address and date of birth, which the
connector leaves out. It is a snapshot, so what you changed since you requested it is missing.

## Your connections

LinkedIn's API doesn't give apps your connections, so the connector reads your data export instead.

### Get your data export

LinkedIn takes a while to send the export, so request it before you need it:

1. On LinkedIn, open **Settings → Data privacy →
   [Get a copy of your data](https://www.linkedin.com/mypreferences/d/download-my-data)** and choose **Connections**.
2. Save the zip archive LinkedIn emails you in your Downloads folder. There is no need to unpack it.
3. In local mode, just ask, for example "Who do I know at Acme?". The connector finds the newest export with your
   connections in your Downloads, Desktop and Pictures folders, zipped or not, and tells you if it passed over a newer file
   it couldn't read.

You can also give Claude the export's path (in local mode) or a link to it, or attach or paste `Connections.csv` (not the zip
archive): Claude then copies its text to the connector, which takes a while for thousands of connections.
If you have changed `Connections.csv` in Excel, save it as **CSV UTF-8**: Excel's plain **CSV** can damage letters with accents.
Excel may also rewrite the dates. The connector reads them in English, German, French, Spanish, Italian, Portuguese, Dutch,
Polish, Swedish, Danish and Norwegian, but not with slashes, such as 03/04/2026, which can be March or April. When you ask about
a period, Claude can tell you how many connections were left out because their date is missing or can't be read.

The export is a snapshot: people you connected with after requesting it aren't in it. Claude sees the date of the newest
connection in the file and can tell you when it's time for a new export.

### Search your connections

Claude can search the export, and count your connections at each company:

| By | How it matches |
|---|---|
| Name | Every word you give, in any order: "Ann Smith" finds Ann Marie Smith |
| Company | One or several, however the name is written: "open ai" finds OpenAI, "jpmorgan" J.P. Morgan, and "Acme" and "Acme Inc." the same people. "&" and "and" are the same |
| Position | Every word you give, in any order: "marketing director" finds Director of Marketing. VP and Vice President, Sr and Senior, or cofounder and co-founder are the same, and "recruiters" finds a Recruiter |
| Connection date | A period, as in "Who did I connect with this year?" |
| Profile address | Whether you are connected with that person, as in "Am I connected with linkedin.com/in/ada-lovelace?" |

Text matches the start of words, ignoring case, accents and hyphens: "ING" finds ING Bank but not Boeing, and "Lodz" finds
"Łódź". Names are also found without their apostrophes, periods and hyphens, and with "ue" for "ü": "obrien" finds O'Brien, and
"Mueller" finds Müller. Email addresses appear only for connections who allow it.

When nobody in the file matches a name or company, Claude gets those that are spelled nearly the same, such as Goldman Sachs for
"Goldmann Sachs", and can ask whether you meant one. Abbreviations aren't recognized, so for "BCG" ask for Boston Consulting
Group too.

Names in other scripts are found however people usually type them, such as Arabic and Hebrew without vowel signs, or Persian
with the letters of an Arabic keyboard. But a name is found only in the script its owner wrote it in: "Wang Wei" doesn't
find 王伟, nor does 王偉, so ask Claude to try the other ways to write it.

## If something goes wrong

The connector's error messages say what to do. For the rest, see [Troubleshooting](../README.md#troubleshooting) and
[Limitations](../README.md#limitations) in the README.

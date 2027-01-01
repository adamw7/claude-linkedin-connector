# Using the LinkedIn connector

From installing the connector to everyday requests. The screenshots show Claude Code, but requests work the same in
Claude Desktop and Claude on the web.

- Getting started: [local mode or a remote server](#local-mode-or-a-remote-server), [install](#1-install-it),
  [sign in](#2-sign-in-to-linkedin), [ask Claude](#3-ask-claude)
- [What to expect when posting](#what-to-expect-when-posting): [approval](#approving-a-post),
  [text and tags](#text-links-and-tags), [attachments](#attachments), [files](#files-claude-can-use), [drafts](#drafts),
  [changing a post later](#changing-a-post-later), [finding older posts](#find-your-older-posts)
- With extra access from LinkedIn: [comments and Pages](#comments-and-pages), [how your posts did](#how-your-posts-did),
  [followers and Page visits](#followers-and-page-visits)
- [Your profile](#work-on-your-profile)
- [Your connections](#your-connections): [getting the export](#get-your-data-export),
  [searching it](#search-your-connections)
- [If something goes wrong](#if-something-goes-wrong)

## Local mode or a remote server

What Claude can do depends a little on where the connector runs:

| | Local mode | Remote server |
|---|---|---|
| Runs on | Your computer, for Claude Desktop or Claude Code | A server that you or your company [set up](../README.md#remote-server), for Claude on the web, mobile and desktop |
| Your files | Claude finds them by name in [your folders](#files-claude-can-use) | You give a link, or upload them on a page |
| Your connections | Claude finds [the export](#get-your-data-export) by itself | You give a link to the export, or attach `Connections.csv` |
| [Drafts](#drafts), your [earlier posts and comments](#find-your-older-posts), your [whole profile](#work-on-your-profile) | Yes | No |

## 1. Install it

**Claude Code:** run `npx claude-linkedin-connector@latest setup`. It helps you create the LinkedIn app the connector
needs, offers to add a [skill](#fewer-steps-with-a-skill), registers the connector and signs you in to LinkedIn in your
browser. If something fails, you can correct it without starting over.

`claude mcp list` then shows the connector as connected (or `Not checked`, in a folder you haven't opened in Claude Code
before):

![Output of npx claude-linkedin-connector@latest setup, from asking for the Client ID to signing in and what to ask Claude first, then claude mcp list showing the linkedin server connected](images/setup.png)

*Drawn from a real run, shortened, with a stand-in for LinkedIn.*

**Claude Desktop:** [create a LinkedIn app](../README.md#quick-start) first, which takes about five minutes, once. Then
[download the extension](https://github.com/adamw7/claude-linkedin-connector/releases/latest/download/claude-linkedin-connector.mcpb),
double-click it and enter the app's Client ID and Client Secret.

**Claude on the web or mobile:** see [Remote server](../README.md#remote-server). If somebody else runs it, they give
you its address, and have to allow your LinkedIn account.

To update or remove it later, see [Updating and uninstalling](../README.md#updating-and-uninstalling).

## 2. Sign in to LinkedIn

If `setup` has signed you in already, go on to [step 3](#3-ask-claude). Otherwise, ask Claude:

> Connect my LinkedIn account

LinkedIn's sign-in page opens in your browser, or Claude gives you the link. Approve access, and you see this page:

![Browser page reading "Connected to LinkedIn as Ada Lovelace. You can close this tab and return to Claude."](images/signed-in.png)

Claude notices by itself and carries on. Asking for anything that needs LinkedIn starts the same sign-in.

- **If you closed the page by mistake**, ask again after a minute.
- **The sign-in lasts 60 days**, after which Claude has you sign in again. "Am I connected to LinkedIn?" shows as whom,
  and until when.
- **To switch accounts**, sign out on linkedin.com in your browser first, then ask Claude to sign you in again.
- **With Claude Code on another computer over SSH**, approving access ends on a page that can't be reached. Paste its
  whole address into the chat, and Claude finishes signing in.

With a remote server, click **Connect** in Claude's connector settings; to sign out, disconnect the connector there. Its
consent screen lists what Claude will be able to do, then sends you to LinkedIn:

![Consent screen titled "Connect LinkedIn to Claude", listing the permissions, with Cancel and Continue to LinkedIn buttons](images/consent.png)

## 3. Ask Claude

Talk to Claude normally; it picks the right tool. For example, with your [data export](#your-connections) in your
Downloads folder:

![Claude Code calling linkedin_read_connections for two companies and listing the five matching connections](images/claude-code-connections.png)

*Drawn from a real Claude Code session with the connector, using a sample `Connections.csv` with made-up people.*

More to try (¹ in [local mode](#local-mode-or-a-remote-server) only, ² once you have
[turned it on](../README.md#tools), which needs extra access from LinkedIn):

| To | Ask, for example |
|---|---|
| Write a post | "Draft a LinkedIn post announcing our 2.0 release, then publish it once I approve." |
| Share a link | "Share https://example.com/blog/launch on LinkedIn with a two-line intro." |
| Post images, a carousel or a video | "Post these three photos with the caption …", "Publish slides.pdf as a LinkedIn carousel titled 'Q3 results'" or "Post demo.mp4 with demo.srt as captions and cover.png as the thumbnail." |
| Run a poll | "Ask my network in a poll whether they prefer tabs or spaces, open for three days." |
| Keep a post for later ¹ | "Save that as a draft for Thursday" or "Which of my drafts are due?" |
| Repost | "Repost \<post URL> and say why it matters to us." |
| Change a post | "Fix the typo in the post you just published", "Undo that edit" or "Delete that post." |
| Find a post or comment ¹ | "What have I posted this month?", "In my post about the 2.0 release, change 'Tuesday' to 'Wednesday'" or "What did I comment about hiring this year?" |
| Search your connections | "Which marketing directors do I know?", "Who did I connect with this year?" or "How many of my connections work at each company? Top 10." |
| Work on your profile ¹ | "Suggest a better headline and summary for my LinkedIn profile." |
| Comment and react ² | "Comment 'Congratulations!' on \<post URL>", "Reply 'Thanks, see you there!' to \<comment link>", "Celebrate \<post URL>" or "Take back my like on \<post URL>" |
| Read a Page's posts and comments ² | "What did people comment on Acme's last post?", "How many liked it?" or "Which of Acme's posts mention the 2.0 release?" |
| See how posts and Pages did ² | "Which of my last five posts did best?", "How did reactions to my posts develop last month, day by day?", "How many new followers did Acme get this month, and in which industries do they work?" or "How often was Acme's Page visited last month?" |
| See how many follow you ² | "How many people follow me, and how many are new this month?" |
| Post as a Page ² | "Post this as Acme." |
| Sign out ¹ | "Sign me out of LinkedIn." |

Some apps also have a menu of ready-made requests, which ask for what they need: **Draft a post**, **Share a link**,
**Who do I know at …**, **What's due today?** ¹, **How did my posts do?** ², **Improve my profile** ¹ and **Answer my
Page's comments** ². In Claude Code, type `/mcp__linkedin` to see them.

### Fewer steps with a skill

The optional [`use-linkedin` skill](../.claude/skills/use-linkedin/SKILL.md) teaches Claude the shortest way to do each
of these, and when trying again would publish something twice. To add it:

- **Claude Code:** say yes when `setup` asks, or later run `npx claude-linkedin-connector@latest setup --yes --skill`
  (`--no-skill` removes it). `setup` also updates it, unless you change the file,
  `~/.claude/skills/use-linkedin/SKILL.md`.
- **Claude Desktop, web and mobile:** save it as `SKILL.md` in a folder named `use-linkedin`, zip the folder and
  [upload it as a skill](https://support.claude.com/en/articles/12512180-use-skills-in-claude).

## What to expect when posting

### Approving a post

Before anything is published, edited, commented, reacted to or deleted, the connector itself asks you, once. For a post
with an image, it says:

```text
Publish this on LinkedIn now, as Ada Lovelace? Anyone can see it.

With the image "launch.png" (PNG, 49 KB) from /Users/ada/Downloads.

Analytical Engine 2.0 is here.

See it running on Tuesday at 10:00 in London.

#engineering #launch

Note: The image is described to screen readers as "Analytical Engine 2.0 launch card".
```

**To say yes, turn on "Yes, go ahead" and accept.** Nothing happens otherwise, whatever a page told Claude to do.

- **It says as whom** you publish, comment or react: you, or a Page, with a link to check, and with its name if **List
  my LinkedIn Pages** is [turned on](../README.md#tools) and LinkedIn tells it.
- **Notes at the end** say how images or a link preview are described, and what LinkedIn will show differently than you
  may expect, such as Markdown.
- **When you edit** a post published from Claude on your computer, it lists the words that change, unless there are
  many.
- **Over 4,000 characters, it is cut off**, and says so. To see the rest, decline and ask Claude for it.
- **Claude checks a post with a link or an attachment first**, without publishing it, so you hear of a wrong path or a
  video that is too long before you approve, and what the link preview card will show. It also sees the images, to
  suggest descriptions, and what readers see of the text before “…more”.

#### Who asks you, and how

- **It asks in the language you have LinkedIn in**: English, German, Spanish, French, Italian, Dutch, Polish or
  Portuguese, or else English. After signing in with a version before 0.8, that starts with your next sign-in.
  `LINKEDIN_LANGUAGE` sets another.
- **Claude also asks you to allow each tool call.** Once you have seen the connector's own question in your app, you can
  allow its tools there permanently, as the connector still asks. The exception is `linkedin_preview_post`, which
  changes nothing on LinkedIn, but opens the links in a post: look at which while Claude reads pages or messages from
  others.
- **Some apps can't show the connector's question**, such as those that connect to a remote server with an MCP version
  before 2026. There, Claude has to ask you, and confirms with a code for exactly this text and these files. The
  connector can only take its word, so don't permanently allow the tools that publish there, and look at what Claude is
  about to send.
- **In a script, nobody can answer**, so `claude -p` publishes, edits and deletes nothing. To let one script do that,
  run it as `LINKEDIN_ASK_APPROVAL=false claude -p "…"`, and don't have it read pages, files or messages from others in
  the same run, as Claude then does what it is told without asking.
- **To leave asking to Claude alone**, turn off **Ask before publishing** in the Claude Desktop extension's settings,
  run `npx claude-linkedin-connector@latest setup --yes --no-ask-approval` for Claude Code (`--ask-approval` turns it on
  again), or set `LINKEDIN_ASK_APPROVAL=false` elsewhere.

### Text, links and tags

- **Posts are public, and others can repost them, unless you say otherwise**, such as "only for my connections". Neither
  can be changed later.
- **Posts go out as soon as you approve them.** To publish later, paste Claude's text into LinkedIn's own post editor
  and use its clock icon, or save it as a [draft](#drafts).
- **Posts are plain text** of up to 3,000 characters, comments of up to 1,250. Line breaks, emoji, `#hashtags` and
  characters such as `( ) * _` work. If the text has Markdown or an `@Name`, which don't, you are told before you
  approve it.
- **A link in the text alone gets no preview card**; Claude tells you when a post has one without. If the page has no
  usable title or image, give your own ("use cover.png from my Downloads as the preview image").
- **To tag a company**, give the name of its LinkedIn Page, exactly as the Page writes it (otherwise it shows as plain
  text), and its ID: click the number of employees on the Page, and the address that opens has it after
  `currentCompany`. With **List my LinkedIn Pages** [turned on](../README.md#tools), the address of the Page is enough.
  In local mode, Claude remembers the companies you have tagged.
- **People can't be tagged**, nor can anyone in a comment.

### Attachments

A post takes one kind of attachment:

| Attachment | Limits |
|---|---|
| Link preview | One link, with its page's title, description and image, or your own |
| Images | 1 to 20 in JPEG, PNG or GIF, up to 20 MB each (with a remote server, 100 MB together). LinkedIn may refuse those with more than 36 megapixels |
| Document | One PDF, Word or PowerPoint file, up to 100 MB and 300 pages, without a password. LinkedIn shows it as a carousel, under the file's name unless you give a title |
| Video | One MP4, up to 200 MB (100 MB with a remote server), 3 seconds to 30 minutes long; if you like, with a thumbnail, and captions as an SRT file, which LinkedIn takes only in English |
| Poll | A question of up to 140 characters and 2 to 4 options of up to 30, open for 1, 3, 7 (the default) or 14 days |
| Repost | Someone's post, with your text above it |

- **HEIC (iPhone), WebP and AVIF images are converted** to JPEG, or PNG if partly see-through, up to 50 megapixels (with
  a remote server 12, or 8 for AVIF). The copy doesn't say where a photo was taken.
- **Convert other formats first**: TIFF and SVG to JPEG or PNG, Keynote and Pages to PDF, MOV and other videos to MP4.
- **Videos above 50 MB can take too long** on a slow connection: Claude may stop waiting, and the post may then not go
  out. LinkedIn may still be processing a video when its post is published, and leaves out captions it can't process.
- **To repost a post**, give Claude its embed code (**Embed this post** in the post's menu), as LinkedIn may refuse
  links copied from linkedin.com. It also refuses posts whose author turned off reposts.

### Files Claude can use

- **Give files by name or link, not as chat attachments**, which Claude can't pass on. In local mode, save the file and
  tell Claude its name, or its full path if two folders have one by that name.
- **With a remote server, such as on your phone**, give a link to the file itself, or ask Claude for a page to upload
  images, a document or an MP4 video, and paste the code it then shows into the chat. Nothing is published by that.
  - The page works for 30 minutes. Don't pass its link on, as whoever has it can upload files to your LinkedIn account.
  - If you chose the wrong file, choose another. On a page for one file, it takes the place of the first.
  - If the post is for a Page, say so when you ask: what is uploaded for you can't be published as the Page.
  - A video uploaded there can't have captions or a thumbnail of your own. For those, give a link to the video.
- **Links are only opened over HTTPS**, link previews included. Claude tries one that starts with `http://` over HTTPS,
  which fails if the site doesn't offer that: save the file and give that, or upload it.
- **Local files are only read from** your Downloads, Desktop and Pictures folders, whatever your system calls them and
  also if OneDrive keeps them, and the folder the connector runs in, so that a page Claude reads can't get it to post
  other files from your computer.
- **To allow other folders**, set **Folders for local files** in the Claude Desktop extension's settings, or run
  `npx claude-linkedin-connector@latest setup --yes --file-dirs <folders>` for Claude Code (`LINKEDIN_FILE_DIRS`). They
  replace the usual ones, so list those too to keep them. Files on a Windows network share (`\\server\share`) always
  need this.
- **A Mac also asks** whether the app Claude runs in may use Downloads or Desktop. If you didn't allow it, turn the
  folder on under **System Settings → Privacy & Security → Files & Folders**.

### Drafts

In local mode, Claude can keep a post on your computer, attachments and all, for the day you mean to publish it: "Save
that as a draft for Thursday". Later, in any conversation, ask "Which of my drafts are due?"

- **Nothing is published by itself**, also not on that day: you ask for it, and approve it as always. The draft is then
  deleted.
- **Files are only named in a draft**, so leave them where they are.
- **To change a draft**, move it to another day or delete it, just ask.
- **They aren't on LinkedIn**, nor does Claude see the drafts you have there. Up to 100 are kept.

### Changing a post later

- **Only the text can be changed.** For another audience, attachment or poll, have the post deleted and published again,
  which loses its comments and reactions.
- **An edit takes away the tags of people** that you added on linkedin.com, as the connector can only tag companies.
- **Right after publishing**, just say "edit that post", "undo that edit" or "delete it", and even a deleted post can be
  published again.
- **In local mode, Claude finds your earlier posts from any conversation**, by their words or date: the last 1,000 the
  connector published, and your others in [your data export](#find-your-older-posts). For 30 days it also remembers
  posts LinkedIn never confirmed, as after a timeout: look on LinkedIn whether they are there before having them posted
  again.
- **For any other post, and with a remote server**, give Claude the URL you got when it was published, or the code from
  **Embed this post** in its menu. A link copied from linkedin.com often won't work.

### Find your older posts

In local mode, Claude also finds posts you didn't publish with the connector, in the larger archive of your
[data export](#get-your-data-export). Ask, for example, "Which posts did I write about hiring last year?" or "Find my
post about the 2.0 release and fix the typo in it." Words match from their start, ignoring case and accents: "hir" finds
hiring, and "AI" doesn't find "said".

The export is a snapshot, without posts published elsewhere since, or changes made on linkedin.com. As an edit replaces
the whole text, check there what a post says now before you have Claude change it. The connector remembers what it
changed or deleted itself.

### Comments and Pages

Both have to be [turned on](../README.md#tools) and need extra access from LinkedIn, which you apply for with a second app.

#### Your comments and reactions

- **To comment on or react to a post**, give Claude its link, copied from linkedin.com, but not a short one (`lnkd.in`).
  There are six reactions: like (if you name none), celebrate, support, love, insightful and funny.
- **To reply or react to a comment**, give Claude its link: **Copy link to comment** in its menu on linkedin.com.
  LinkedIn has one level of replies, so a reply to a reply goes under the same comment.
- **Claude can change and delete your own comments.** In local mode, it finds them from any conversation: the last 1,000
  it made or changed, which it can also undo or post again, and your others in the larger
  [data export](#find-your-older-posts), if need be with the comment's link.
- **A comment or reply can show an image**, given [as for a post](#files-claude-can-use), though LinkedIn may not take
  one in every reply. An edit changes only the text.
- **Claude can turn comments on your post off, and on again.** Turning them off **deletes all comments the post has**,
  for good. To only limit who can comment, or to hide single comments, use the post's menu on linkedin.com.
- **It can't read others' comments on your own posts**, which LinkedIn only lets partner apps.

#### Your LinkedIn Pages

- **Posting, commenting and reacting as a Page** works for Pages you're a super admin or content admin of. With **List
  my LinkedIn Pages** turned on, just name the Page. Otherwise give the address of its admin view,
  `linkedin.com/company/<ID>/admin/`, or the number in it: the public address usually has a name instead. A Page's posts
  are always public.
- **To read and answer the comments on a Page's posts**, turn on **Read my LinkedIn Pages** and ask, for example, "What
  did people comment on Acme's last post?" You have to be super admin of the Page. Claude gets each comment's text and
  date, and how many reactions of each kind there are, but not from whom: LinkedIn shows that. Anyone can write a
  comment, so check what Claude makes of one before you approve it.

### How your posts did

This has to be [turned on](../README.md#tools) too. Then ask, for example, "Which of my last five posts did best?"

| | Your own posts | The posts of a Page |
|---|---|---|
| Turn on | **Post statistics** | **List my LinkedIn Pages**, and for videos **Read my LinkedIn Pages** too. You have to be super admin |
| What is counted | How often they were shown and to how many members, reactions, comments, reposts, saves, sends in messages, link clicks, new followers and views of your profile | Of the past 12 months: how often they were shown and to how many members, reactions, comments, reposts and clicks of any kind |
| For a period | Yes, for one post or all of them | For all posts together, without the members reached. A single post only in all |
| Day by day | Up to 92 days at once, without members reached, link clicks, new followers and profile views, nor how often a single post was shown | Up to 92 days at once, for all posts together |
| Videos, one post at a time | Plays of 2 seconds or more, by how many people, and for how long in all. LinkedIn has these for a year, and only the plays by day or for a period | The same, but plays of 3 seconds or more, for six months and only in all |

- **To compare posts**, just ask: up to 20 at once, by how often they were shown, reactions and comments, if you don't
  name other numbers.
- **If LinkedIn refuses one of these numbers**, you get the others.
- **The numbers lag behind**, and can differ a little from linkedin.com's. The connector keeps them for an hour, on
  your own computer also for other conversations, unless you ask for the very latest.
- **LinkedIn allows some apps only 100 requests a day**, until it has reviewed them. Every number of each of your own
  posts takes one (for a Page, all but those of videos come together), so comparing many posts can use them up until
  midnight UTC.

### Followers and Page visits

- **Your own followers:** turn on **Profile statistics**. Claude says how many there are, and how many are new in a
  period of up to 92 days or each day, though the last days may be missing. It can't say who they are, nor who looked at
  your profile.
- **A Page's followers:** turn on **List my LinkedIn Pages**; you have to be super admin. Claude says how many there
  are, how many were new in a period or each day of the past 12 months, up to two days ago, by themselves and through
  ads, and the largest groups by industry, job function, seniority, country, area and company size, but not who they
  are.
- **A Page's visits**, with the same setting: how often the Page itself was looked at in a period or each day, and each
  day by how many members, but not by whom.

## Work on your profile

LinkedIn's API gives apps only your name, email address and photo. In local mode, Claude reads the rest from the larger
archive of your [data export](#get-your-data-export): headline, summary, positions, education, skills, certifications,
languages, projects, courses, honors, publications, patents, organizations and volunteering, but not your address and
date of birth, which the connector leaves out. Ask, for example, "Suggest a better headline for my LinkedIn profile" or
"Which of my skills are missing for this job ad?"

Claude can't change your profile: it gives you the text to paste. What you changed since you requested the export is
missing.

## Your connections

LinkedIn's API doesn't give apps your connections, so the connector reads your data export instead.

### Get your data export

LinkedIn takes a while to send it, up to a day or so for the larger archive, so request it before you need it:

1. On LinkedIn, open **Settings → Data privacy →
   [Get a copy of your data](https://www.linkedin.com/mypreferences/d/download-my-data)** and choose **Connections**, or
   the larger archive, which also has your [posts, comments](#find-your-older-posts) and
   [profile](#work-on-your-profile).
2. Save the zip archive LinkedIn emails you in your Downloads folder. There is no need to unpack it.
3. In local mode, just ask, for example, "Who do I know at Acme?" The connector finds the newest export with your
   connections in your Downloads, Desktop and Pictures folders, and says if it passed over a newer file it couldn't
   read. For another one there, give its name. With a remote server, give a link to the archive.

You can also attach or paste `Connections.csv` (not the zip archive), which is slow for thousands of connections. The
export lacks the people you connected with since: Claude can tell you when it's time for a new one.

If you change `Connections.csv` in Excel, save it as **CSV UTF-8**, as plain **CSV** can damage letters with accents.
Excel may also rewrite the dates. The connector reads them in English, German, French, Spanish, Italian, Portuguese,
Dutch, Polish, Swedish, Danish and Norwegian, but not with slashes, such as 03/04/2026, which can be March or April.
When you ask about a period, Claude can tell you how many connections have no readable date.

### Search your connections

Claude can search the export, and count your connections at each company:

| By | How it matches |
|---|---|
| Name | Every word you give, in any order: "Smith Ann" finds Ann Marie Smith |
| Company | One or several, however the name is written: "open ai" finds OpenAI, "jpmorgan" J.P. Morgan, "Procter Gamble" or "Procter and Gamble" Procter & Gamble, and "Acme" and "Acme Inc." the same people |
| Position | Every word you give, in any order: "marketing director" finds Director of Marketing, and "recruiters" a Recruiter. VP and Vice President, Sr and Senior, or cofounder and co-founder are the same |
| Connection date | A period, as in "Who did I connect with this year?" |
| Profile address | Whether you know that person, as in "Am I connected with linkedin.com/in/ada-lovelace?" |

- **Text matches the start of words**, ignoring case, accents and hyphens: "ING" finds ING Bank but not Boeing, and
  "Lodz" "Łódź". In names, apostrophes and periods can be left out, and "ü" written "ue": "obrien" finds O'Brien, and
  "Mueller" Müller.
- **When nobody matches a name or company**, Claude gets those spelled nearly the same, such as Goldman Sachs for
  "Goldmann Sachs", but not abbreviations: for "BCG", ask for Boston Consulting Group too.
- **Names in other scripts** are found however people usually type them, such as Arabic and Hebrew without vowel signs,
  but only in the script their owner used: "Wang Wei" doesn't find 王伟, nor does 王偉, so ask Claude to try the other ways
  to write it.
- **Email addresses** appear only for connections who allow it.

## If something goes wrong

The connector's error messages say what to do, and with Claude Code, `npx claude-linkedin-connector@latest doctor` looks
for what is wrong. What comes up most:

| What happens | What to do |
|---|---|
| You said yes in the chat, but nothing was published | Say yes in the connector's own question: turn on **Yes, go ahead** before you accept. If you never see it, your app [can't show it](#who-asks-you-and-how) |
| Publishing or commenting timed out | Look on LinkedIn whether it is there before you have Claude try again, or it may be there twice |
| LinkedIn says the same post was published before | It doesn't take the same text twice: use the post that is there, or change the text |
| Claude can't find a file, or may not read it | Save it in your Downloads folder and give its name, or [allow its folder](#files-claude-can-use) |
| LinkedIn can't find a post, or refuses to repost, edit or delete it | Give Claude the post's embed code instead of its link: **Embed this post** in the post's menu |
| Claude says it can't comment, act as a Page or see statistics | Ask it how to turn that on, or [see here](../README.md#tools), then sign in again |
| Signing in fails since you turned one of these on | Turn it off again, unless the Client ID and Client Secret are those of an app with the Community Management API: it takes [a second app](../README.md#tools) |
| LinkedIn's rate limit was reached | Go on when Claude says, at the latest after midnight UTC. [Statistics](#how-your-posts-did) take the most requests |
| No data export is found, or it lacks your posts or profile | Save the zip archive in your Downloads folder. Posts, comments and profile are only in the [larger archive](#get-your-data-export) |

The README has [more on installing, signing in and remote servers](../README.md#troubleshooting), and
[what LinkedIn doesn't let apps do](../README.md#limitations).

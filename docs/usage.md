# Using the LinkedIn connector

From installing the connector to everyday requests. Except with Claude Code, whose `setup` walks you through it, create a
LinkedIn app first, as described in the [quick start](../README.md#quick-start). The screenshots show Claude Code, but
requests work the same in Claude Desktop and Claude on the web.

- Getting started: [install](#1-install-it), [sign in](#2-sign-in-to-linkedin), [ask Claude](#3-ask-claude)
- [What to expect when posting](#what-to-expect-when-posting): [approval](#approving-a-post), [text and
  tags](#text-links-and-tags), [attachments](#attachments), [files](#files-claude-can-use), [drafts](#drafts),
  [changing a post later](#changing-a-post-later), [finding older posts](#find-your-older-posts), [comments and
  Pages](#comments-and-pages), [how your posts did](#how-your-posts-did)
- [Your profile](#work-on-your-profile)
- [Your connections](#your-connections): [getting the export](#get-your-data-export), [searching it](#search-your-connections)

## 1. Install it

**Claude Code:** run `npx claude-linkedin-connector@latest setup`. It asks for your app's Client ID and Client Secret, with
the steps to create the app if you haven't yet, offers to add a [skill](#fewer-steps-with-a-skill), registers the connector
and signs you in to LinkedIn in your browser. If something is refused or fails, you can correct it without starting over.

`claude mcp list` then shows the connector as connected (or `Not checked`, in a folder you haven't opened in Claude Code
before):

![Output of npx claude-linkedin-connector@latest setup, from asking for the Client ID to signing in and what to ask Claude first, then claude mcp list showing the linkedin server connected](images/setup.png)

*Drawn from a real run, shortened, with a stand-in for LinkedIn.*

**Claude Desktop:** [download the extension](https://github.com/adamw7/claude-linkedin-connector/releases/latest/download/claude-linkedin-connector.mcpb)
and double-click it. **Claude on the web or mobile:** see [Remote server](../README.md#remote-server).

To update or remove it later, see [Updating and uninstalling](../README.md#updating-and-uninstalling).

## 2. Sign in to LinkedIn

If `setup` has signed you in already, go on to [step 3](#3-ask-claude). Otherwise, ask Claude:

> Connect my LinkedIn account

LinkedIn's sign-in page opens in your browser; if it doesn't, Claude gives you the link. Approve access, and the browser
lands on this page:

![Browser page reading "Connected to LinkedIn as Ada Lovelace. You can close this tab and return to Claude."](images/signed-in.png)

Claude notices by itself and carries on. Asking for something that needs LinkedIn starts the same sign-in, so you needn't
ask for it first.

- **If you closed the page by mistake**, ask again after a minute and it opens anew.
- **The sign-in lasts 60 days.** "Am I connected to LinkedIn?" shows as whom, and until when.
- **To switch accounts**, sign out on linkedin.com in your browser first, then ask Claude to sign you in again.
- **With Claude Code on another computer over SSH**, approving access ends on a page that can't be reached. That is fine: copy its whole
  address from the browser's address bar and paste it into the chat, and Claude finishes signing in.

With a remote server, click **Connect** in Claude's connector settings. The connector's own consent screen lists what Claude
will be able to do, then sends you to LinkedIn:

![Consent screen titled "Connect LinkedIn to Claude", listing the permissions, with Cancel and Continue to LinkedIn buttons](images/consent.png)

## 3. Ask Claude

Talk to Claude normally; it picks the right tool. For example, with your [data export](#your-connections) in your
Downloads folder:

![Claude Code calling linkedin_read_connections for two companies and listing the five matching connections](images/claude-code-connections.png)

*Drawn from a real Claude Code session with the connector, using a sample `Connections.csv` with made-up people.*

More things to try. Those marked ¹ work in local mode only, and those marked ² need
[extra LinkedIn access](../README.md#tools):

| To | Ask, for example |
|---|---|
| Write a post | "Draft a LinkedIn post announcing our 2.0 release, then publish it once I approve." |
| Share a link | "Share https://example.com/blog/launch on LinkedIn with a two-line intro." |
| Post images, a carousel or a video | "Post these three photos with the caption …", "Publish slides.pdf as a LinkedIn carousel titled 'Q3 results'" or "Post demo.mp4 with demo.srt as captions and cover.png as the thumbnail." |
| Run a poll | "Ask my network in a poll whether they prefer tabs or spaces, open for three days." |
| Keep a post for later ¹ | "Save that as a draft for Thursday" or "Which of my drafts are due?" |
| Repost | "Repost \<post URL> and say why it matters to us." |
| Change a post | "Fix the typo in the post you just published", "Undo that edit" or "Delete that post." |
| Find a post or comment ¹ | "What have I posted on LinkedIn this month?", "In my post about the 2.0 release, change 'Tuesday' to 'Wednesday'" or "What did I comment about hiring this year?" |
| Search your connections | "Which marketing directors do I know?", "Who did I connect with this year?" or "How many of my connections work at each company? Top 10." |
| Work on your profile ¹ | "Suggest a better headline and summary for my LinkedIn profile." |
| Comment and react ² | "Comment 'Congratulations!' on \<post URL>", "Reply 'Thanks, see you there!' to \<comment link>", "Like \<comment link>" or "Take back my like on \<post URL>" |
| Read a Page's posts and comments ² | "What did people comment on Acme's last post?", "How many liked it?" or "Which of Acme's posts mention the 2.0 release?" |
| See how posts did ² | "How did my last post do?", "How did reactions to my posts develop last month, day by day?" "Which of my last five posts did best?" "How did Acme's posts do last week?", "How many new followers did Acme get this month, and in which industries do they work?" or "How often was Acme's Page visited last month?" |
| See how many follow you ² | "How many people follow me, and how many are new this month?" |
| Post as a Page ² | "Post this as Acme." |
| Sign out ¹ | "Sign me out of LinkedIn." |

Apps that have a menu for them also offer ready-made requests, which ask for what they need: **Draft a post**, **Share a link**, **Who do I know at …**,
**What's due today?** ¹, **How did my posts do?** ², **Improve my profile** ¹ and **Answer my Page's comments** ². In Claude Code, type
`/mcp__linkedin` to see them.

### Fewer steps with a skill

The optional [`use-linkedin` skill](../.claude/skills/use-linkedin/SKILL.md) teaches Claude the shortest way to do each of
these, and when trying again would publish something twice. To add it:

- **Claude Code:** say yes when `setup` asks, or later run `npx claude-linkedin-connector@latest setup --yes --skill`. It goes to
  `~/.claude/skills/use-linkedin/SKILL.md`, and `setup` updates it along with the connector, unless you change the file.
  `--no-skill` removes it again.
- **Claude Desktop, web and mobile:** save it as `SKILL.md` in a folder named `use-linkedin`, zip the folder and
  [upload it as a skill](https://support.claude.com/en/articles/12512180-use-skills-in-claude).

## What to expect when posting

### Approving a post

- **You approve everything, once.** Before anything is published, edited, commented, reacted to or deleted, the connector
  asks for your OK with the exact text, the attached files by their own names and where they are from, a link preview's
  description and how Claude describes images to screen readers. To say yes, turn on **Yes, go ahead** and accept: nothing
  happens otherwise, whatever a page Claude read told it to do. If you don't want it, tell Claude what to change.
- **It asks in your language**, the one you have LinkedIn in, if that is English, German, Spanish, French, Italian, Dutch, Polish or Portuguese, and
  otherwise in English. If you signed in before the connector could do that, it starts with your next sign-in. `LINKEDIN_LANGUAGE` sets another.
- **When you publish, comment or react, it says as whom**: you, by name, or a Page, with a link to check it is the right one.
  With **List my LinkedIn Pages** [turned on](../README.md#tools), it also has the Page's name, if LinkedIn tells it.
- **Claude checks a post with a link or an attachment first**, without publishing it, so a wrong path or format, a
  document with too many pages or a video that is too long shows up before you approve, and tells you what the link preview card will show. It also sees the images, so it can suggest how to describe them to
  people who can't, and what readers see of the text before they choose “…more”.
- **A question over 4,000 characters is cut off**, and says so. To see the rest first, decline and ask Claude for it.
- **Claude also asks you to allow each tool call.** Once you have seen the connector's own question in the app you use, you
  can allow its tools there permanently: the connector still asks each time. Not so for `linkedin_preview_post`, which changes
  nothing on LinkedIn, but opens the links in a post: while Claude reads pages or messages from others, look at which.
- **Some apps can't show the connector's question**, among them those that connect to a remote server with an MCP version
  before 2026. There, Claude is told to ask you, and confirms with a code from the connector that stands for exactly this text
  and these files. The connector has to take Claude's word that you approved, so don't permanently allow the tools that publish
  in such an app, and look at what Claude is about to send.
- **In a script, nobody can answer**, so `claude -p` publishes, edits and deletes nothing, and Claude says why. To let one
  script do that, run it as `LINKEDIN_ASK_APPROVAL=false claude -p "…"`. Claude then does what the script tells it to without
  asking, so don't have it read pages, files or messages from others in the same run.
- **To leave asking to Claude alone**, turn off **Ask before publishing** in the Claude Desktop extension's settings, or run
  `npx claude-linkedin-connector@latest setup --yes --no-ask-approval` for Claude Code (`--ask-approval` turns it on again).
  Elsewhere, set `LINKEDIN_ASK_APPROVAL=false`.

### Text, links and tags

- **Posts are public, and others can repost them, unless you say otherwise**, such as "only for my connections". Neither can
  be changed later.
- **Posts go out as soon as you approve them**, as LinkedIn's API can't schedule them. To publish later, paste
  Claude's text into LinkedIn's own post editor and use the clock icon there, or save it as a [draft](#drafts).
- **Posts are plain text**, without Markdown. Line breaks, emoji and `#hashtags` work, and characters such as `( ) * _`
  are escaped so LinkedIn doesn't cut the post short. If the text has Markdown or an `@Name` all the same, the question whether
  to publish says so.
- **A post can have up to 3,000 characters** and a comment 1,250.
- **A link in the text alone gets no preview card**, so Claude tells you when a post has one without a preview. If the page has
  no usable title or image, give your own ("use cover.png from my Downloads as the preview image").
- **To tag a company**, tell Claude the name of its LinkedIn Page, exactly as the Page writes it (otherwise it shows as plain
  text), and its ID. In local mode, Claude remembers the companies you have tagged. With **List my LinkedIn Pages** [turned on](../README.md#tools), the
  address of the Page is enough. Otherwise, for the ID, click the number of employees on the company's Page: the address of the search it opens has
  it after `currentCompany`.
- **People can't be tagged**, nor can anyone in a comment: `@Name` stays plain text.

### Attachments

A post takes one kind of attachment:

| Attachment | Limits |
|---|---|
| Link preview | One link, with its page's title, description and image, or your own |
| Images | 1 to 20 in JPEG, PNG or GIF, up to 20 MB each (with a remote server, 100 MB together). LinkedIn may refuse those with more than 36 megapixels |
| Document | One PDF, Word or PowerPoint file, up to 100 MB and 300 pages, without a password. LinkedIn shows it as a carousel |
| Video | One MP4 of up to 200 MB (100 MB with a remote server), between 3 seconds and 30 minutes long; if you like, with your own thumbnail and captions as an SRT file, which LinkedIn takes only in English |
| Poll | A question of up to 140 characters and 2 to 4 options of up to 30, open for 1, 3, 7 or 14 days (a week unless you say otherwise) |
| Repost | Someone's post, with your text above it |

- **iPhone photos (HEIC), WebP and AVIF images are converted** to JPEG, or to PNG if parts of them are see-through, up to 50 megapixels (with a
  remote server 12, or 8 for AVIF). The copy doesn't say where a photo was taken.
- **Convert other formats first**: TIFF and SVG images to JPEG or PNG, Keynote and Pages files to PDF, MOV and other videos to MP4.
- **Videos above 50 MB can take too long** on a slow connection: Claude may stop waiting for the upload, and the post may then
  not go out. LinkedIn may still be processing a video when Claude says the post is published, and leaves out captions it can't
  process.
- **To repost a post**, give Claude its embed code (**Embed this post** in the post's menu): LinkedIn may refuse links
  copied from linkedin.com. It also refuses posts whose author turned off reposts.

### Files Claude can use

- **Give files by name or link, not as chat attachments**, which Claude sees but can't pass on. In local mode, save the file and
  tell Claude its name, or its full path if two folders have a file by that name.
- **With a remote server, such as on your phone**, ask Claude for a page to upload the file, or give a link to the file itself. The page takes images,
  a document or an MP4 video, which go to your LinkedIn account without being published. Then copy the code it shows and paste it into the chat. The
  link works for 30 minutes; whoever has it can upload files to your account, but not publish them, so don't pass it on.
- **Local files are only read from** your Downloads, Desktop and Pictures folders, whatever your system calls them and also if
  OneDrive keeps them, and the folder the connector runs in. So a page or document Claude reads can't get it to post other
  files from your computer.
- **To allow other folders**, set **Folders for local files** in the Claude Desktop extension's settings, or run
  `npx claude-linkedin-connector@latest setup --yes --file-dirs <folders>` for Claude Code (`LINKEDIN_FILE_DIRS`). They
  replace the usual ones, so list those too to keep them. On Windows, files on a network share (`\\server\share`) need their
  folder allowed this way too.
- **A Mac also asks** whether the app Claude runs in may use Downloads or Desktop. If you didn't allow it, turn the folder
  on under **System Settings → Privacy & Security → Files & Folders**.

### Drafts

In local mode, Claude can keep a post on your computer, with everything it has and, if you like, the day you mean to publish it: "Save that as a draft for
Thursday". Later, in any conversation, ask "Which of my drafts are due?"

- **Nothing is published by itself**, also not on that day: you ask for it, and approve it as always. The draft is then deleted.
- **Files are only named in a draft**, so leave them where they are until it is published.
- **They aren't on LinkedIn**, nor does Claude see the drafts you have there. Up to 100 are kept.

### Changing a post later

- **Only the text can be changed.** For another audience, attachment or poll, the post has to be deleted and published again,
  which loses its comments and reactions.
- **Right after publishing**, just say "edit that post" or "delete it". Claude also gets the text from before, so you can say
  "undo that edit" or have a deleted post published again. For a post published from Claude on your computer, the question
  whether to edit it lists the words that change, unless there are many.
- **In local mode, Claude finds your earlier posts from any conversation**, by their words or date: the last 1,000 the connector
  published, and your others in [your data export](#find-your-older-posts). For 30 days it also remembers posts LinkedIn never
  confirmed, as after a timeout. Look on LinkedIn whether they are there before you have Claude post one again.
- **For any other post, and in remote mode**, give Claude the URL you got from it when the post was published, or the code from
  the post's **Embed this post** menu item. A link copied from linkedin.com often won't work.

### Find your older posts

In local mode, Claude also finds posts you didn't publish with the connector, in the
[data export](#get-your-data-export) you download from LinkedIn. Choose the larger archive, as the quick one has no posts;
LinkedIn takes up to a day or so to send it. Then ask, for example "Which posts did I write about hiring last year?" or "Find
my post about the 2.0 release and fix the typo in it."

Claude finds a post by the start of its words, ignoring case and accents: "hir" finds hiring, and "AI" doesn't find "said".

The export is a snapshot: it lacks posts published elsewhere since, and has those you edited or deleted on linkedin.com as they
were. As an edit replaces the whole text, check on LinkedIn what a post says now before you have Claude change it. What you
change or delete with Claude, the connector remembers.

### Comments and Pages

Both have to be [turned on](../README.md#tools) and need extra access from LinkedIn.

- **To reply to a comment**, give Claude its link: **Copy link to comment** in the comment's menu on linkedin.com. LinkedIn has one
  level of replies, so a reply to a reply goes under the comment that one answers.
- **Claude can change and delete your own comments.** In local mode, it finds them from any conversation: the last 1,000 it made or
  changed, which it can also undo or post again, and your others in the larger [data export](#find-your-older-posts). If the export
  only says which post a comment is on, Claude needs the comment's link to change it.
- **A comment or reply can show an image**: give Claude the file as for a [post](#files-claude-can-use). LinkedIn may not take one in every reply. An
  edit changes only the text.
- **Claude can turn comments on your post off, and on again.** LinkedIn then **deletes all comments the post has**, for good, which the question whether
  to do it says. To only limit who can comment, or to hide single comments, use the post's menu on linkedin.com.
- **It can't read others' comments on your own posts**, which LinkedIn only lets partner apps, but it can on a Page's.
- **To answer the comments on a Page's posts**, turn on **Read my LinkedIn Pages** and ask, for example, "What did people comment
  on Acme's last post?" Claude gets the text and date of each comment, but not the name of who wrote it, which LinkedIn doesn't
  tell: its link shows it. The Page has to be one you're super admin of. Anyone can write a comment, so before you approve what
  Claude makes of one, check that it is what you want.
- **For the reactions to a Page's post or a comment on it**, the same setting does. Claude gets how many there are of each kind, but not the names of who reacted:
  open the post to see those.
- **Posting as a Page** works for Pages you're a super admin or content admin of. With **List my LinkedIn Pages** turned on, just
  name the Page. Otherwise give the number in the address of its admin view, `linkedin.com/company/<ID>/admin/`, or that address:
  the public one usually has a name instead. A Page's posts are always public.

### How your posts did

With **Post statistics** [turned on](../README.md#tools), Claude can tell you how often one of your posts, or all of them, were
shown, to how many members, and how many reactions, comments, reposts, saves, link clicks and new followers they got: in all,
within a period or, for up to 92 days at once, day by day. If LinkedIn refuses one of these numbers, you get the others.

- **Not counted by day**: members reached, link clicks, new followers and profile views, nor the impressions of a single post.
- **For a post with a video**, it can also say how often the video was played for 2 seconds or more, by how many people, and for how long in all.
  LinkedIn has these numbers for a year, and only the plays by day or for a period. For the videos of a Page, turn on **Read my LinkedIn Pages** as well as
  **List my LinkedIn Pages**: LinkedIn has their numbers for six months, only in all, and counts a play from 3 seconds on.
- **For the posts of a Page** you're super admin of, turn on **List my LinkedIn Pages** instead, or both. LinkedIn counts the past 12
  months only, clicks of any kind instead of link clicks, a single post only in all, and members reached by day but not for a period.
- **For your own followers**, turn on **Profile statistics**. Claude says how many people follow you, and how many are new in a period of up to 92 days or
  each day. The last days may still be missing. It can't say who they are, nor who looked at your profile.
- **For the followers of a Page** you're super admin of, turn on **List my LinkedIn Pages** too. Claude says how many there are, and how many are new
  in a period or each day, by themselves and through ads. LinkedIn counts them for the past 12 months, up to two days ago. It doesn't tell who they are, but
  Claude can say what they have in common: the largest groups by industry, job function, seniority, country, area and size of their company.
- **For the visits to a Page** you're super admin of, the same setting does: how often the Page itself was looked at in a period or each day, and each day by how
  many members. LinkedIn doesn't tell who they were.
- **To compare posts**, just ask, for example "Which of my last five posts did best?" Claude can look at up to 20 at once.
- **The numbers lag behind** and can differ a little from what linkedin.com shows. The connector also keeps them for an hour: ask for the very latest if you
  need those.
- **LinkedIn allows some apps only 100 requests a day**, until it has reviewed them. Every number of each of your own posts takes one (for
  a Page, all of them together), so comparing many posts can use them up until midnight UTC.

## Work on your profile

LinkedIn's API gives apps only your name, email address and photo. In local mode, Claude reads the rest from the larger
[data export](#find-your-older-posts): headline, summary, positions, education, skills, certifications, languages, projects, courses,
honors, publications, patents, organizations and volunteering. Ask, for example "Suggest a better headline for my LinkedIn profile" or
"Which of my skills are missing for this job ad?"

Claude can't change your profile: it gives you the text to paste. The connector leaves out your address and date of birth, which the
export also has. What you changed since you requested the export is missing.

## Your connections

LinkedIn's API doesn't give apps your connections, so the connector reads your data export instead.

### Get your data export

LinkedIn takes a while to send the export, so request it before you need it:

1. On LinkedIn, open **Settings → Data privacy →
   [Get a copy of your data](https://www.linkedin.com/mypreferences/d/download-my-data)** and choose **Connections**, or the
   larger archive, which also has your [posts, comments](#find-your-older-posts) and [profile](#work-on-your-profile).
2. Save the zip archive LinkedIn emails you in your Downloads folder. There is no need to unpack it.
3. In local mode, just ask, for example "Who do I know at Acme?". The connector finds the newest export with your
   connections in your Downloads, Desktop and Pictures folders, and tells you if it passed over a newer file it couldn't read.

You can also give Claude the export's path (in local mode) or a link to it, or attach or paste `Connections.csv` (not the zip
archive), which takes a while for thousands of connections.

If you change `Connections.csv` in Excel, save it as **CSV UTF-8**, as its plain **CSV** can damage letters with accents. Excel may also
rewrite the dates. The connector reads them in English, German, French, Spanish, Italian, Portuguese, Dutch, Polish, Swedish,
Danish and Norwegian, but not with slashes, such as 03/04/2026, which can be March or April. When you ask about a period, Claude
can tell you how many connections were left out because their date is missing or can't be read.

The export is a snapshot, without the people you connected with since. Claude sees the date of the newest connection in it and can
tell you when it's time for a new one.

### Search your connections

Claude can search the export, and count your connections at each company:

| By | How it matches |
|---|---|
| Name | Every word you give, in any order: "Smith Ann" finds Ann Marie Smith |
| Company | One or several, however the name is written: "open ai" finds OpenAI, "jpmorgan" J.P. Morgan, and "Acme" and "Acme Inc." the same people. "&" and "and" are the same, and can be left out: "Procter Gamble" finds Procter & Gamble |
| Position | Every word you give, in any order: "marketing director" finds Director of Marketing. VP and Vice President, Sr and Senior, or cofounder and co-founder are the same, and "recruiters" finds a Recruiter |
| Connection date | A period, as in "Who did I connect with this year?" |
| Profile address | Whether you are connected with that person, as in "Am I connected with linkedin.com/in/ada-lovelace?" |

- **Text matches the start of words**, ignoring case, accents and hyphens: "ING" finds ING Bank but not Boeing, and "Lodz" finds
  "Łódź". Names are also found without their apostrophes and periods, and with "ue" for "ü": "obrien" finds O'Brien, and "Mueller"
  finds Müller.
- **When nobody matches a name or company**, Claude gets those spelled nearly the same, such as Goldman Sachs for "Goldmann Sachs".
  Abbreviations aren't recognized, so for "BCG" ask for Boston Consulting Group too.
- **Names in other scripts** are found however people usually type them, such as Arabic and Hebrew without vowel signs, but only in
  the script their owner wrote them in: "Wang Wei" doesn't find 王伟, nor does 王偉, so ask Claude to try the other ways to write it.
- **Email addresses** appear only for connections who allow it.

## If something goes wrong

The connector's error messages say what to do. With Claude Code, `npx claude-linkedin-connector@latest doctor` looks for what is wrong. For the rest, see [Troubleshooting](../README.md#troubleshooting) and
[Limitations](../README.md#limitations) in the README.

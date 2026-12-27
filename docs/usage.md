# Using the LinkedIn connector

From installing the connector to everyday requests. Except with Claude Code, whose `setup` walks you through it,
create a LinkedIn app first, as described in the [quick start](../README.md#quick-start). The screenshots use Claude
Code, but the requests work the same in Claude Desktop and Claude on the web.

## 1. Install it

For Claude Code, `npx claude-linkedin-connector@latest setup` asks for your app's Client ID and Client Secret, with the
steps to create the app if you haven't yet (press Enter to open LinkedIn's page for it and copy the redirect URL), registers
the connector and signs you in to LinkedIn in your browser. If LinkedIn refuses the Client ID or Client Secret, setup asks for
them again. If signing in fails otherwise, or LinkedIn shows an error and you press Ctrl+C, it lets you try again or correct
them, without starting over.
`claude mcp list` then shows it as connected:

![Output of npx claude-linkedin-connector@latest setup, from asking for the Client ID to signing in, then claude mcp list showing the linkedin server connected](images/setup.png)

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
your Downloads folder, still zipped:

![Claude Code calling linkedin_read_connections for two companies and listing the five matching connections](images/claude-code-connections.png)

*Drawn from a real Claude Code session with the connector, using a sample `Connections.csv` with made-up people.*

More things to try:

| Ask | Tool used |
|---|---|
| "What's my LinkedIn profile?" | `linkedin_get_profile` |
| "How many of my connections work at each company? Top 10." | `linkedin_read_connections` |
| "Who did I connect with this year?" | `linkedin_read_connections` |
| "Draft a LinkedIn post announcing our 2.0 release, then publish it once I approve." | `linkedin_create_post` |
| "Share https://example.com/blog/launch on LinkedIn with a two-line intro." | `linkedin_create_post` (link preview) |
| "Post these three photos with the caption …" | `linkedin_create_post` (images) |
| "Publish slides.pdf as a LinkedIn carousel titled 'Q3 results'." | `linkedin_create_post` (document) |
| "Post demo.mp4 with a line about the new release." | `linkedin_create_post` (video) |
| "Ask my network in a poll whether they prefer tabs or spaces, open for three days." | `linkedin_create_post` (poll) |
| "Repost <post URL> and say why it matters to us." | `linkedin_create_post` (repost) |
| "Fix the typo in the post you just published." / "Undo that edit." | `linkedin_edit_post` |
| "Delete that post." | `linkedin_delete_post` |
| "Which marketing directors do I know?" | `linkedin_read_connections` |
| "What have I posted on LinkedIn this month?" (local mode) | `linkedin_list_posts` |
| "In my post about the 2.0 release, change 'Tuesday' to 'Wednesday'." (local mode, any conversation) | `linkedin_list_posts`, then `linkedin_edit_post` |
| "Comment 'Congratulations!' on <post URL>" / "Like <post URL>" | `linkedin_comment_on_post` / `linkedin_react_to_post` (need extra LinkedIn access) |
| "Delete that comment." / "Take back my like on <post URL>" | `linkedin_delete_comment` / `linkedin_remove_reaction` (need extra LinkedIn access) |
| "Sign me out of LinkedIn." | `linkedin_logout` |

### Fewer steps with a skill

The [`use-linkedin` skill](../.claude/skills/use-linkedin/SKILL.md) teaches Claude the shortest way to do each of these: which
tools to call and which to skip, how to search thousands of connections without reading them all, and when trying again would
publish something twice. The connector works without it. To add it:

- **Claude Code:** save the file as `~/.claude/skills/use-linkedin/SKILL.md`. In a clone of this repository, Claude Code finds it
  by itself.
- **Claude Desktop, web and mobile:** save it as `SKILL.md` in a folder named `use-linkedin`, zip the folder and
  [upload it as a skill](https://support.claude.com/en/articles/12512180-use-skills-in-claude).

## What to expect when posting

- **You approve every post, once.** Say what you want published, edited, commented, reacted to or deleted, and the
  connector asks for your OK with the exact text, the attached files, the description on a link's preview card and how
  Claude describes images to screen readers. It does nothing unless you accept, whatever a page Claude read told it to
  do. If you don't accept, tell Claude what to change. To go over the text before that, ask for a draft.
- **Claude also asks you to allow each tool call**, unless you've allowed it permanently. Once you have seen the connector's own
  question in the app you use, you can do that for its tools there: the connector still asks each time.
- **Some apps can't show that question**, among them those that connect to a remote server with an MCP version before 2026.
  There, the connector refuses until Claude passes on a code that stands for exactly this text and these files, and tells
  Claude to do so only after your OK. That way nothing else than what Claude checked gets published, but the connector has to take
  Claude's word that you approved. So don't permanently allow the tools that publish in such an app, and look at what Claude
  is about to send.
- **To leave asking to Claude alone**, turn off **Ask before publishing** in the Claude Desktop extension's settings, or run
  `npx claude-linkedin-connector@latest setup --yes --no-ask-approval` for Claude Code (`--ask-approval` turns it on again).
  Elsewhere, set `LINKEDIN_ASK_APPROVAL=false`.
- **Claude checks a post with a link or an attachment first**, without publishing it: it loads the images, document or
  video, so a wrong path or format shows up before you approve, and tells you what the link preview card will show. It also
  warns of images with more than 36 megapixels, which LinkedIn may refuse. If the page has no usable title or image, give your own ("use cover.png from my Downloads as the preview image"). A link in the text
  alone gets no card, so Claude tells you when a post has one without a link preview.
- **Write plain text.** LinkedIn doesn't render Markdown. Line breaks, emoji and `#hashtags` work, and the connector
  escapes characters such as `( ) * _` so LinkedIn doesn't cut the post short. `@Name` doesn't tag anyone. If
  the text has Markdown or an `@Name` all the same, the question whether to publish says so. A post can have up to 3,000
  characters and a comment 1,250; for a longer draft, the connector tells Claude how much to cut.
- **Posts go out as soon as you approve them**: LinkedIn's API can't schedule them or save drafts. To publish later, ask
  Claude for the final text, paste it into LinkedIn's own post editor and use the clock icon there.
- **Only the text can be changed afterwards.** For another audience or attachment, the post has to be deleted and
  published again, which loses its comments and reactions.
- **One kind of attachment per post**: a link preview, 1–20 images (JPEG, PNG or GIF, up to 20 MB each, and with a remote
  server 100 MB together), one PDF or Office document (up to 100 MB and 300 pages), one MP4 video, a poll, or a post to
  repost. Convert iPhone photos (HEIC) and WebP images to JPEG or PNG, and export Keynote or Pages files as PDF.
- **Videos** can have up to 200 MB (100 MB with a remote server); convert MOV and other formats to MP4 first. Above 50 MB,
  Claude may stop waiting for the upload on a slow connection, and the post may then not go out. LinkedIn
  may still be processing the video when Claude says the post is published.
- **Polls** have a question of up to 140 characters and 2 to 4 options of up to 30, and stay open for 1, 3, 7 or 14
  days (a week unless you say otherwise). LinkedIn doesn't let anyone change a poll once it is published.
- **To repost a post**, give Claude its embed code (**Embed this post** in the post's menu): LinkedIn may refuse links
  copied from linkedin.com. It also refuses posts whose author turned off reposts.
- **To tag a company**, tell Claude the name of its LinkedIn Page, exactly as the Page writes it, and its ID; if the name
  doesn't match, LinkedIn shows it as plain text. For the ID, click the number of employees on the company's Page: the
  address of the search it opens has it after `currentCompany`. Claude can't tag people, or anyone in a comment.
- **Give files by name or link, not as chat attachments**: Claude sees what's in those, but can't pass the file on.
  In local mode, save the file and tell Claude its name; the connector asks for the full path if two folders have a
  file by that name, and lists similar names if none has. With a remote server, give a link to the file itself.
- **Local files are only read from** your Downloads, Desktop and Pictures folders (whatever your system calls them, such as
  Pobrane or Téléchargements, and also the ones OneDrive keeps on Windows) and the folder the connector runs in, so a page or document Claude reads can't get it to post other files
  from your computer. To allow other folders, set **Folders for local files** in the Claude Desktop extension's
  settings, or run `npx claude-linkedin-connector@latest setup --yes --file-dirs <folders>` for Claude Code (`LINKEDIN_FILE_DIRS`); for
  a file outside them, the error message gives the value to use. On Windows, files on a network share
  (`\\server\share`) need their folder allowed this way too. A Mac also asks whether the app Claude runs in may use Downloads
  or Desktop: if you didn't allow it, turn the folder on under **System Settings → Privacy & Security → Files & Folders**.
- **Claude gets the post's URL back**, so you can say "edit that post" or "delete it" right afterwards. For a post
  published from Claude on your computer, the question whether to edit it lists the words that change, unless there are many.
  Claude also gets the text it had before you edited or deleted it, so you can say "undo that edit" or post it again.
- **Claude can't read your feed or past posts**: LinkedIn only lets partner apps. In local mode the connector
  remembers the last 100 posts it published, with their text, so you can find them by words or date and edit or
  delete them from any conversation.
  It also remembers for 30 days which posts LinkedIn never confirmed, as after a timeout. Those may be on LinkedIn or not,
  so look there before you have Claude post one again.
  For other posts, or in remote mode, keep the URL Claude gives you: a link copied from linkedin.com often won't
  work, but the code from the post's **Embed this post** menu item will.
- **Comments can only be written on posts**: Claude can't reply to a comment, react to one or edit one. Given a link to a
  comment, it says so instead of acting on the post the comment is on. It can delete your own comments (if turned on).
- **Posting as a Page** (if turned on) works for Pages you're a super admin or content admin of. Name the Page by
  the address of its admin view, `linkedin.com/company/<ID>/admin/`: its public address usually has a name instead
  of the number LinkedIn needs. A Page's posts are always public.

## Your connections

LinkedIn's API doesn't give apps your connections, so the connector reads your data export instead. LinkedIn takes a while
to send it, so request it before you need it: on LinkedIn, open **Settings → Data privacy →
[Get a copy of your data](https://www.linkedin.com/mypreferences/d/download-my-data)**, choose **Connections**,
and save the zip archive LinkedIn emails you. In local mode, just ask: the connector finds the newest export with your connections in your Downloads,
Desktop and Pictures folders, zipped or not, and tells you if it passed over a newer file it couldn't read. You can also give its path or a link, or attach or paste
`Connections.csv` (not the zip archive): Claude then copies its text to the connector, which takes a while for
thousands of connections.

The export is a snapshot: people you connected with after requesting it aren't in it. Claude sees the date of the newest
connection in the file and can tell you when it's time for a new export.

Claude can search it by name, company (one or several), position or connection date, and count your connections at each
company. Matching ignores case, accents and hyphens ("Lodz" finds "Łódź"), takes "&" and "and" for the same, and looks
at the start of words ("ING" finds ING Bank but not Boeing). A name or position matches when it has every word you give,
in any order ("Ann Smith" finds Ann Marie Smith, "marketing director" finds Director of Marketing), and in positions VP
and Vice President, Sr and Senior, or cofounder and co-founder are the same. Email addresses appear only for connections
who allow it. To see whether you are connected with someone, give Claude the address of their profile, as in "Am I
connected with linkedin.com/in/ada-lovelace?".

Names in other scripts are found however people usually type them, such as Arabic and Hebrew without vowel signs, or Persian
with the letters of an Arabic keyboard. But a name is found only in the script its owner wrote it in: "Wang Wei" doesn't
find 王伟, nor does 王偉, so ask Claude to try the other ways to write it.

If something goes wrong, see [Troubleshooting](../README.md#troubleshooting).

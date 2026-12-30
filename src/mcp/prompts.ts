import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { given } from './inputs.js';
import type { Toolkit } from './toolkit.js';

/**
 * Ready-made requests, which apps offer in a menu (Claude Code as /mcp__linkedin__draft_post), so that nobody has to know what to ask
 * for. Each reads as if the user had typed it, and leaves out what can't be done with the tools there are. What it takes is
 * optional, as Claude can ask for it.
 */
export function registerPrompts(server: McpServer, { history, drafts, statistics, localFileDirs, readsPageComments }: Toolkit): void {
  /** Offers the request `words` gives, of which the user can fill in one thing, `field`, or leave it out. */
  const prompt = (id: string, title: string, description: string, field: { name: string; description: string } | undefined, words: (value: string | undefined) => string[]) => {
    const messages = (value?: string) => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text: words(given(value)?.trim()).join('\n') } }] });
    if (!field) return void server.registerPrompt(id, { title, description }, () => messages());
    const argsSchema = z.object({ [field.name]: z.string().optional().describe(field.description) });
    server.registerPrompt(id, { title, description, argsSchema }, (args) => messages(args[field.name]));
  };

  prompt('draft_post', 'Draft a post', 'Write a LinkedIn post together, and publish it only if you like it', { name: 'topic', description: 'What it is about' }, (topic) => [
    topic ? `Draft a LinkedIn post about this: ${topic}` : 'Help me write a LinkedIn post. Ask me what it is about first, and who should read it.',
    ...(history ? ['Look at my last few posts first, to match how I write. If there are none, go on without.'] : []),
    'Make the first two lines worth reading on, as LinkedIn cuts the rest off at first. Use plain text, and no more than three hashtags.',
    `Show it to me here, and change it until I am happy with it. Then ask whether to publish it${drafts ? ' or keep it as a draft' : ''}.`,
  ]);
  prompt('share_link', 'Share a link', 'Share a web page on LinkedIn, with an introduction of your own', { name: 'url', description: 'The address of the page' }, (url) => [
    url ? `I want to share this on LinkedIn: ${url}` : 'I want to share a link on LinkedIn. Ask me for it.',
    'Suggest two or three lines to go above it that say why it is worth reading, rather than what it is. Ask me what I think of it if you need to.',
    'Tell me what its preview card will show, and publish it once I am happy with both.',
  ]);
  prompt('who_do_i_know', 'Who do I know at …', 'Search your connections by company, job or name', { name: 'who', description: 'A company, a job or a name' }, (who) => [
    who ? `Who do I know on LinkedIn: ${who}?` : 'Search my LinkedIn connections for me. Ask me for a company, a job or a name.',
    'Look in my data export from LinkedIn. If there is none, tell me how to get it.',
    'List whom you find with their job and company, those I am most likely to want first, and say how old the export is if that matters.',
  ]);
  if (drafts) {
    prompt('due_drafts', "What's due today?", 'Go through the drafts you meant to publish by today', undefined, () => [
      'Which of my LinkedIn drafts are due by today?',
      'Show me them one at a time, and ask for each whether to publish it, change it, move it to another day or delete it.',
    ]);
  }
  if (statistics) {
    prompt('how_did_my_posts_do', 'How did my posts do?', 'Compare your latest posts, and see what worked', undefined, () => [
      'How did my LinkedIn posts of the past four weeks do?',
      history ? 'Find them, and compare them in one call.' : 'Ask me for the links to the posts, and compare them in one call.',
      'Then tell me in a few sentences what the ones that did best have in common, and what I should try next. Say so if there are too few to tell.',
    ]);
  }
  if (localFileDirs !== undefined) {
    prompt('improve_profile', 'Improve my profile', 'Get suggestions for your headline and summary', { name: 'goal', description: 'What you want from it, such as a new job or clients' }, (goal) => [
      `Suggest a better headline and summary for my LinkedIn profile.${goal ? ` What I want from it: ${goal}` : ' Ask me first what I want from it, such as a new job or clients.'}`,
      'Read my profile in my data export from LinkedIn. If there is none, tell me how to get it.',
      "Use only what the profile says or I tell you. Give me the text to paste, as you can't change the profile yourself.",
    ]);
  }
  if (readsPageComments) {
    prompt('page_comments', "Answer my Page's comments", 'Go through what people commented on your LinkedIn Page', { name: 'page', description: 'The name of the Page' }, (page) => [
      `What did people comment on the last posts of ${page ? `our LinkedIn Page ${page}` : 'my LinkedIn Page'}?`,
      'Sum it up, show me the comments that need an answer, and suggest one for each. Post none before I say so.',
    ]);
  }
}

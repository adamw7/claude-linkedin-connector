import { z } from 'zod';
import { UserInputError } from '../../errors.js';
import {
  companyFinder,
  connectedDay,
  type Connection,
  countCompanies,
  findConnectionsExports,
  foldPosition,
  parseConnections,
  searchConnections,
  similarFinder,
  titleWords,
} from '../../linkedin/connections.js';
import { MAX_TABLE_BYTES } from '../../linkedin/data-export.js';
import { foldText, matchesWordStart } from '../../linkedin/search-text.js';
import { unsearchedFolders } from '../../paths.js';
import { advise } from '../advice.js';
import { DATA_EXPORT_URL, latest, searchExports } from '../exports.js';
import { checkPeriod, given, inPeriod, isoDate, nonEmpty } from '../inputs.js';
import { OPENS_LINKS, type Toolkit } from '../toolkit.js';

/** The most connections one call returns: a client such as Claude Code warns above 10,000 tokens, about 200 of them. */
const MAX_LISTED = 200;

/** For how many companies nobody works at to look for similar names: more are a list to go through, not a name that was misspelled. */
const MAX_CORRECTED = 10;

/** Longer than any name, company or job title; matching takes longer the more text there is to match. */
const MAX_FILTER_CHARACTERS = 200;
const filterText = z.string().max(MAX_FILTER_CHARACTERS, {
  error: `A filter can have at most ${MAX_FILTER_CHARACTERS} characters. Shorten it: the first words are enough to match.`,
});

/** The connections in an export and, when it was looked for rather than passed, which file has them and what newer ones it was read instead of. */
interface ReadExport {
  connections: Connection[];
  file?: string;
  damagedFiles?: string[];
  skippedFiles?: Array<{ file: string; reason: string }>;
}

/**
 * Reads the newest export in `dirs` that has the connections: one requested for other data, such as messages, lacks them, one
 * whose download was cut off can't be read, and a file may only be named like one. When there is none, the error says why.
 */
async function readNewestExport(dirs: string[], read: (path: string) => Promise<Connection[]>): Promise<ReadExport> {
  const exports = await findConnectionsExports(dirs);
  const searched = dirs.join(', ') || 'any folder: local files are disabled';
  if (exports.length === 0) {
    // An export may well be in a folder that couldn't be looked in, and a new one takes LinkedIn a while.
    const unsearched = await unsearchedFolders(dirs);
    throw new UserInputError(
      `No LinkedIn data export was found in ${searched}.${unsearched} ${unsearched ? 'If you have none yet, request' : 'Request'} ` +
        `one at ${DATA_EXPORT_URL} (choose Connections) and save the zip archive LinkedIn emails you in one of those folders, or pass its path.`,
    );
  }
  const { found, damaged, skipped } = await searchExports(exports, read);
  if (found) return { connections: found.content, file: found.file, damagedFiles: nonEmpty(damaged), skippedFiles: nonEmpty(skipped) };
  if (skipped.length > 0) {
    const others = exports.length - skipped.length;
    throw new UserInputError(
      `No LinkedIn data export that could be read was found in ${searched}. ${skipped.map(({ file, reason }) => `${file}: ${reason}`).join(' ')} ` +
        `${others > 0 ? `The other ${others === 1 ? 'export there is' : `${others} exports there are`} damaged or without a Connections.csv. ` : ''}` +
        `If the user has another export, pass its path; otherwise request one at ${DATA_EXPORT_URL} (choose Connections).`,
    );
  }
  if (damaged.length > 0) {
    const others = exports.filter((path) => !damaged.includes(path));
    throw new UserInputError(
      `The LinkedIn data export${damaged.length > 1 ? 's' : ''} in ${searched} (${damaged.join(', ')}) ${damaged.length > 1 ? 'are' : 'is'} damaged or incomplete` +
        `${others.length > 0 ? `, and ${others.join(', ')} ${others.length > 1 ? 'have' : 'has'} no Connections.csv` : ''}. ` +
        `Download the archive again at ${DATA_EXPORT_URL}, or request a new one there (choose Connections), and save it in one of those folders.`,
    );
  }
  throw new UserInputError(
    `The LinkedIn data export${exports.length > 1 ? 's' : ''} in ${searched} (${exports.join(', ')}) ${exports.length > 1 ? 'have' : 'has'} no Connections.csv. ` +
      `Request your data again at ${DATA_EXPORT_URL}, choose Connections, and save the zip archive LinkedIn emails you in one of those folders.`,
  );
}

/** Searching the member's exported connections. */
export function registerConnectionTools(toolkit: Toolkit): void {
  const { mode, localFileDirs, exportSources, tool, loadExport } = toolkit;

  const connectionSchema = z.object({
    name: z.string(),
    profileUrl: z.string().optional(),
    email: z.string().optional(),
    company: z.string().optional(),
    position: z.string().optional(),
    connectedOn: z.string().optional(),
  });

  tool(
    'linkedin_read_connections',
    {
      title: 'Read exported LinkedIn connections',
      description:
        "Searches the user's 1st-degree connections in LinkedIn's data export, as LinkedIn's API doesn't offer them. " +
        `If they have none yet, tell them to request one at ${DATA_EXPORT_URL} (choose Connections). ` +
        (localFileDirs !== undefined
          ? 'Without file or csv, the newest export in the folders local files may come from is read. '
          : 'Pass the text of Connections.csv as csv when the user attached or pasted it (an attached zip archive cannot be passed on), or a link to the file. ') +
        'Filters match the start of words, ignoring case and accents. Results are newest first. ' +
          'If latestConnectedOn is not recent, tell the user that newer connections are missing. ' +
          'companyCounts shows where the network is concentrated.',
      // Strict: with a mistyped filter dropped, connections that don't match would be returned as if they did.
      inputSchema: z.strictObject({
        file: z.string().optional().describe(`Connections.csv or LinkedIn's export zip archive, as ${exportSources}.`),
        csv: z.string().optional().describe('The text of Connections.csv, when the user pasted or attached it.'),
        query: filterText.optional().describe(
          'A name, in any order of its words ("ann" finds Ann and Annette, not Joanna), or a phrase in the company, position or email; pass job titles as position. ' +
            'If that finds nobody in the whole file, those with every word in any of these fields are found ("engineer at google"). ' +
            'Or the address of a profile (linkedin.com/in/…), to see whether that person is a connection. ' +
            'Names are found only in the script the member wrote them in: if nobody is, try the others ("Wang Wei", "王伟" and "王偉").',
        ),
        company: z.union([filterText, z.array(filterText).min(1).max(100)]).optional().describe(
          'Only connections at this company, or at any of these: "ING" finds ING Bank but not Boeing. ' +
            'Ignores punctuation and spaces ("open ai" finds OpenAI), and Inc., Ltd, GmbH and the like.',
        ),
        position: z.union([filterText, z.array(filterText).min(1).max(100)]).optional().describe(
          'Only connections with this job, or any of these: "marketing director" finds Director of Marketing. VP, Sr and Jr also find what they are short for; ' +
            'pass other names of the job too (["cto", "chief technology officer"]).',
        ),
        connectedAfter: isoDate.optional().describe('Only connections made on or after this date (YYYY-MM-DD).'),
        connectedBefore: isoDate.optional().describe('Only connections made on or before this date (YYYY-MM-DD).'),
        limit: z.number().int().min(0).max(MAX_LISTED).default(50).describe('Maximum connections to return. 0 returns only the counts.'),
        offset: z.number().int().min(0).default(0).describe('How many to skip: pass nextOffset for the next page.'),
        companyCounts: z.number().int().min(1).max(1000).optional().describe('Also count the matching connections at each company, for up to this many companies.'),
      }),
      outputSchema: z.object({
        file: z.string().optional().describe('The export that was found and read, when no file or csv was passed.'),
        damagedFiles: advise(
          z.array(z.string()).optional(),
          'These newer exports are damaged, so an older one was read. Tell the user, who can download them from LinkedIn again.',
        ),
        skippedFiles: advise(
          z.array(z.object({ file: z.string(), reason: z.string() })).optional(),
          "These newer files couldn't be read as an export. Tell the user if one of them may be their newest.",
        ),
        total: z.number().describe('Connections in the file.'),
        latestConnectedOn: z.string().optional().describe(
          'When the newest connection in the whole file was made.',
        ),
        matched: z.number().describe('Connections matching the filters.'),
        undated: advise(
          z.number().optional().describe('Connections left out by connectedAfter or connectedBefore because the file has no date for them.'),
          'So many were left out because the file has no date for them. Tell the user, as some may belong to the period.',
        ),
        offset: z.number(),
        connections: z.array(connectionSchema),
        nextOffset: z.number().optional().describe('There are more matches from here on.'),
        companies: z.array(z.object({ company: z.string(), count: z.number() })).optional().describe('With companyCounts, most connections first.'),
        didYouMean: advise(
          z.array(z.object({ searched: z.string(), similar: z.array(z.string()) })).optional().describe('For a company or query that nobody matches: nearly the same names in the file.'),
          'Nobody matches what was searched, but the file has these names, which are nearly the same. Ask the user whether they meant one before saying that they know nobody.',
        ),
        companiesTotal: z.number().optional().describe('How many companies the matching connections are at.'),
        withoutCompany: z.number().optional().describe('Matching connections with no company listed.'),
      }),
      // Only on a remote server may `file` be a link.
      annotations: localFileDirs === undefined ? OPENS_LINKS : { readOnlyHint: true, openWorldHint: false },
    },
    async (args, { signal }) => {
      checkPeriod(args, 'connectedAfter', 'connectedBefore');
      const [file, csv] = [args.file, args.csv].map(given);
      if (file !== undefined && csv !== undefined) throw new UserInputError('Pass either file or csv, not both.');
      // A remote server doesn't hold whole export archives in memory for anyone who asks.
      const read = async (source: string) => parseConnections(await loadExport(source, signal, mode === 'local' ? undefined : MAX_TABLE_BYTES));
      const readExport = async (): Promise<ReadExport> => {
        if (file !== undefined) return { connections: await read(file) };
        if (csv !== undefined) return { connections: parseConnections(csv) };
        if (localFileDirs === undefined) throw new UserInputError('Pass either file or csv.');
        return readNewestExport(localFileDirs, read);
      };
      const { connections: all, ...found } = await readExport();
      const anyOf = (texts: string | string[] | undefined) => [texts ?? []].flat().filter((text) => foldText(text) !== '');
      const findCompanies = companyFinder(all);
      const companies = anyOf(args.company).map((searched) => ({ searched, found: findCompanies(searched) }));
      const positions = anyOf(args.position).map((title) => titleWords(foldText(title)));
      const inCompany = (company: string | undefined) => company !== undefined && companies.some(({ found }) => found.has(company));
      const inPosition = (position: string | undefined) => {
        const folded = foldPosition(position ?? '');
        return positions.some((words) => words.every((word) => matchesWordStart(folded, word)));
      };
      const query = args.query ?? '';
      const ofQuery = searchConnections(all, query);
      const ofAnyDate = ofQuery.filter(
        ({ company, position }) => (companies.length === 0 || inCompany(company)) && (positions.length === 0 || inPosition(position)),
      );
      const matches = ofAnyDate.filter((connection) => inPeriod(connectedDay(connection), args.connectedAfter, args.connectedBefore));
      const byDate = args.connectedAfter !== undefined || args.connectedBefore !== undefined;
      const undated = byDate ? ofAnyDate.filter((connection) => connectedDay(connection) === undefined).length : 0;
      // Newest first (the sort is stable); the export is usually in this order already, and undated rows go last.
      const sorted = matches.toSorted((a, b) => (connectedDay(b) ?? '').localeCompare(connectedDay(a) ?? ''));
      const page = sorted.slice(args.offset, args.offset + args.limit);
      const next = args.offset + page.length;
      const counts = args.companyCounts === undefined ? undefined : countCompanies(matches);
      // What nobody in the file matches may only be misspelled, and "you know nobody there" would then be wrong.
      const unknown = companies.filter(({ found }) => found.size === 0).map(({ searched }) => searched);
      const suggest = (texts: string[], people: string[]) => {
        if (texts.length === 0) return [];
        const similarTo = similarFinder([...people, ...countCompanies(all).map(({ company }) => company)]);
        return texts.map((searched) => ({ searched, similar: similarTo(searched) })).filter(({ similar }) => similar.length > 0);
      };
      const didYouMean = [...suggest(ofQuery.length === 0 ? [query] : [], all.map(({ name }) => name)), ...suggest(unknown.slice(0, MAX_CORRECTED), [])];
      return {
        ...found,
        total: all.length,
        latestConnectedOn: latest(all.map(connectedDay)),
        matched: matches.length,
        undated: undated > 0 ? undated : undefined,
        offset: args.offset,
        // The name has the first and last name, which would only make the answer longer.
        connections: page.map(({ firstName: _first, lastName: _last, ...connection }) => connection),
        nextOffset: page.length > 0 && next < matches.length ? next : undefined,
        didYouMean: nonEmpty(didYouMean),
        companies: counts?.slice(0, args.companyCounts),
        companiesTotal: counts?.length,
        withoutCompany: counts && matches.filter((connection) => !connection.company).length,
      };
    },
  );
}

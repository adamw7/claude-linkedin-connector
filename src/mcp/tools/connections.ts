import { z } from 'zod';
import { UserInputError } from '../../errors.js';
import {
  companyFinder,
  type Connection,
  countCompanies,
  findConnectionsExports,
  foldPosition,
  foldText,
  matchesWordStart,
  MAX_CONNECTIONS_BYTES,
  MAX_EXPORT_BYTES,
  NoConnectionsCsvError,
  parseConnections,
  searchConnections,
  similarFinder,
  titleWords,
} from '../../linkedin/connections.js';
import { readSource } from '../../linkedin/media.js';
import { DamagedZipError } from '../../linkedin/zip.js';
import { unsearchedFolders } from '../../paths.js';
import { checkPeriod, given, inPeriod, isoDate, nonEmpty } from '../inputs.js';
import type { Toolkit } from '../toolkit.js';

/** The most connections one call returns: a client such as Claude Code warns above 10,000 tokens, about 200 of them. */
const MAX_LISTED = 200;

/** For how many companies nobody works at to look for similar names: more are a list to go through, not a name that was misspelled. */
const MAX_CORRECTED = 10;

/** Where members request their data export, which holds Connections.csv. */
const DATA_EXPORT_URL = 'https://www.linkedin.com/mypreferences/d/download-my-data';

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
  const damaged: string[] = [];
  const skipped: Array<{ file: string; reason: string }> = [];
  for (const file of exports) {
    try {
      const connections = await read(file);
      return {
        connections,
        file,
        damagedFiles: nonEmpty(damaged),
        skippedFiles: nonEmpty(skipped),
      };
    } catch (error) {
      if (error instanceof DamagedZipError) damaged.push(file);
      else if (!(error instanceof UserInputError)) throw error;
      else if (!(error instanceof NoConnectionsCsvError)) skipped.push({ file, reason: error.message });
    }
  }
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
  const { mode, localFileDirs, mediaSources, tool, sources } = toolkit;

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
        "Reads the user's 1st-degree connections from the Connections.csv file in LinkedIn's data export (LinkedIn's API does not offer connections). " +
        `If the user has no export yet, tell them to request one at ${DATA_EXPORT_URL} (choose Connections). ` +
        (localFileDirs !== undefined
          ? 'Pass the file (Connections.csv or the zip archive LinkedIn sent), or its text as csv; with neither, the newest export that has them is read from the folders local files may come from. '
          : 'Pass the text of Connections.csv as csv when the user attached or pasted it (an attached zip archive cannot be passed on), or a link to the file. ') +
        'Filter with query, company, position and connection dates; text matches the start of words, ignoring case and accents. Results are newest first and paged with limit and offset. ' +
          'The export is a snapshot: if its latestConnectedOn is not recent, tell the user that newer connections are missing. ' +
          'Set companyCounts to also see how many matching connections work at each company, e.g. to find where the network is concentrated.',
      // Strict: with a mistyped filter dropped, connections that don't match would be returned as if they did.
      inputSchema: z.strictObject({
        file: z.string().optional().describe(`Connections.csv or LinkedIn's export zip archive, as ${mediaSources}.`),
        csv: z.string().optional().describe('The contents of Connections.csv, when the user pasted or attached the text.'),
        query: filterText.optional().describe(
          'Text that must start a word in the name, company, position or email ("ann" finds Ann and Annette, not Joanna). For names, each word counts, in any order ("ann smith" finds Ann Marie Smith); other text is searched as a phrase, so pass job titles as position. ' +
            'If that finds nobody in the whole file, those with every word in any of these fields are found ("engineer at google"). ' +
            "Pass the address of a profile (linkedin.com/in/…) to see whether that person is a connection. Ignores case, accents and marks in names (\"obrien\" finds O'Brien, \"mueller\" Müller). " +
            'Names are found only in the script the member wrote them in: if nobody is, try the others ("Wang Wei", "王伟" and "王偉").',
        ),
        company: z.union([filterText, z.array(filterText).min(1).max(100)]).optional().describe(
          'Only connections whose company has a word starting with this text, or with any of these texts (e.g. ["xyz", "abc"] for everyone at xyz or abc). ' +
            '"ING" finds ING Bank but not Boeing. Ignores case, accents, punctuation and spaces ("open ai" finds OpenAI), and Inc., Ltd, GmbH and the like, which people often leave out: "Acme Inc." finds Acme too.',
        ),
        position: z.union([filterText, z.array(filterText).min(1).max(100)]).optional().describe(
          'Only connections whose position has these words, in any order, or those of any of these texts: "marketing director" finds Director of Marketing. ' +
            'Words such as "of" don\'t count, and VP and Vice President, Sr and Senior, and Jr and Junior are the same, as are cofounder and co-founder, or frontend and front-end. ' +
            'Pass other names of the job too (e.g. ["cto", "chief technology officer"]). A plural finds the singular. Words match from their start, ignoring case and accents.',
        ),
        connectedAfter: isoDate.optional().describe('Only connections made on or after this date (YYYY-MM-DD).'),
        connectedBefore: isoDate.optional().describe('Only connections made on or before this date (YYYY-MM-DD).'),
        limit: z.number().int().min(0).max(MAX_LISTED).default(50).describe('Maximum connections to return; page with offset for more. 0 returns only the counts.'),
        offset: z.number().int().min(0).default(0).describe('Number of matching connections to skip, for paging.'),
        companyCounts: z.number().int().min(1).max(1000).optional().describe('Also return the companies with the most matching connections, up to this many, with their counts.'),
      }),
      outputSchema: z.object({
        file: z.string().optional().describe('The export that was found and read, when no file or csv was passed.'),
        damagedFiles: z.array(z.string()).optional().describe(
          'Newer exports that are damaged or incomplete, so an older one was read. Tell the user, who can download them from LinkedIn again.',
        ),
        skippedFiles: z.array(z.object({ file: z.string(), reason: z.string() })).optional().describe(
          "Newer files that look like an export but couldn't be read as one, so an older one was read. Tell the user if one of them may be their newest export.",
        ),
        total: z.number().describe('Connections in the file.'),
        latestConnectedOn: z.string().optional().describe(
          'When the newest connection in the whole file was made (YYYY-MM-DD). Anyone the user connected with after the export is missing from it.',
        ),
        matched: z.number().describe('Connections matching the filters.'),
        undated: z.number().optional().describe(
          'Connections that match the other filters, but that connectedAfter or connectedBefore left out because the file has no date for them, or none that can be read. ' +
            'Tell the user how many, as some may belong to the period.',
        ),
        offset: z.number(),
        connections: z.array(connectionSchema),
        nextOffset: z.number().optional().describe('Pass as offset to get the next page, when there are more matches.'),
        companies: z.array(z.object({ company: z.string(), count: z.number() })).optional().describe('Matching connections per company, most first, when companyCounts is set.'),
        didYouMean: z.array(z.object({ searched: z.string(), similar: z.array(z.string()) })).optional().describe(
          'For a company or query that nobody in the whole file matches: people and companies in it with nearly the same name. Ask the user whether they meant one before saying that they know nobody.',
        ),
        companiesTotal: z.number().optional().describe('Distinct companies among the matching connections.'),
        withoutCompany: z.number().optional().describe('Matching connections with no company listed.'),
      }),
      // Open world: `file` may be a link, which it downloads.
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, { signal }) => {
      checkPeriod(args, 'connectedAfter', 'connectedBefore');
      const [file, csv] = [args.file, args.csv].map(given);
      if (file !== undefined && csv !== undefined) throw new UserInputError('Pass either file or csv, not both.');
      // A remote server doesn't hold whole export archives in memory for anyone who asks.
      const maxBytes = mode === 'local' ? MAX_EXPORT_BYTES : MAX_CONNECTIONS_BYTES;
      const read = async (source: string) => parseConnections((await readSource(source, maxBytes, 'file', { ...sources, signal })).data);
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
      const dated = (value: string | undefined) => (value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined);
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
      const matches = ofAnyDate.filter(({ connectedOn }) => inPeriod(dated(connectedOn), args.connectedAfter, args.connectedBefore));
      const byDate = args.connectedAfter !== undefined || args.connectedBefore !== undefined;
      const undated = byDate ? ofAnyDate.filter(({ connectedOn }) => dated(connectedOn) === undefined).length : 0;
      // Newest first (the sort is stable); the export is usually in this order already, and undated rows go last.
      const sorted = matches.toSorted((a, b) => (dated(b.connectedOn) ?? '').localeCompare(dated(a.connectedOn) ?? ''));
      const latest = all.map(({ connectedOn }) => dated(connectedOn) ?? '').reduce((newest, date) => (date > newest ? date : newest), '');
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
        latestConnectedOn: latest || undefined,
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

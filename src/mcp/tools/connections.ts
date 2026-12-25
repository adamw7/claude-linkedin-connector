import { z } from 'zod';
import { UserInputError } from '../../errors.js';
import {
  type Connection,
  countCompanies,
  findConnectionsExports,
  foldText,
  matchesWords,
  matchesWordStart,
  MAX_CONNECTIONS_BYTES,
  MAX_EXPORT_BYTES,
  NoConnectionsCsvError,
  parseConnections,
} from '../../linkedin/connections.js';
import { readSource } from '../../linkedin/media.js';
import { given, inPeriod, isoDate } from '../inputs.js';
import type { Toolkit } from '../toolkit.js';

/** Where members request their data export, which holds Connections.csv. */
const DATA_EXPORT_URL = 'https://www.linkedin.com/mypreferences/d/download-my-data';

/** Longer than any name, company or job title; matching takes longer the more text there is to match. */
const MAX_FILTER_CHARACTERS = 200;
const filterText = z.string().max(MAX_FILTER_CHARACTERS, {
  error: `A filter can have at most ${MAX_FILTER_CHARACTERS} characters. Shorten it: the first words are enough to match.`,
});

/** Searching the member's exported connections. */
export function registerConnectionTools(toolkit: Toolkit): void {
  const { mode, localFileDirs, mediaSources, tool, sources } = toolkit;

  const connectionSchema = z.object({
    name: z.string(),
    firstName: z.string(),
    lastName: z.string(),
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
          'Text that must start a word in the name, company, position, email or profile URL ("ann" finds Ann and Annette, not Joanna). For names, each word counts, in any order ("ann smith" finds Ann Marie Smith). Ignores case and accents.',
        ),
        company: z.union([filterText, z.array(filterText).min(1).max(100)]).optional().describe(
          'Only connections whose company has a word starting with this text, or with any of these texts (e.g. ["xyz", "abc"] for everyone at xyz or abc). ' +
            '"ING" finds ING Bank but not Boeing. Ignores case and accents.',
        ),
        position: z.union([filterText, z.array(filterText).min(1).max(100)]).optional().describe(
          'Only connections whose position has these words, in any order, or those of any of these texts: "marketing director" finds Director of Marketing. ' +
            'Pass other names of the job too (e.g. ["cto", "chief technology officer"]). Words match from their start, ignoring case and accents.',
        ),
        connectedAfter: isoDate.optional().describe('Only connections made on or after this date (YYYY-MM-DD).'),
        connectedBefore: isoDate.optional().describe('Only connections made on or before this date (YYYY-MM-DD).'),
        limit: z.number().int().min(0).max(1000).default(100).describe('Maximum connections to return. 0 returns only the counts.'),
        offset: z.number().int().min(0).default(0).describe('Number of matching connections to skip, for paging.'),
        companyCounts: z.number().int().min(1).max(1000).optional().describe('Also return the companies with the most matching connections, up to this many, with their counts.'),
      }),
      outputSchema: z.object({
        file: z.string().optional().describe('The export that was found and read, when no file or csv was passed.'),
        total: z.number().describe('Connections in the file.'),
        latestConnectedOn: z.string().optional().describe(
          'When the newest connection in the whole file was made (YYYY-MM-DD). Anyone the user connected with after the export is missing from it.',
        ),
        matched: z.number().describe('Connections matching the filters.'),
        offset: z.number(),
        connections: z.array(connectionSchema),
        nextOffset: z.number().optional().describe('Pass as offset to get the next page, when there are more matches.'),
        companies: z.array(z.object({ company: z.string(), count: z.number() })).optional().describe('Matching connections per company, most first, when companyCounts is set.'),
        companiesTotal: z.number().optional().describe('Distinct companies among the matching connections.'),
        withoutCompany: z.number().optional().describe('Matching connections with no company listed.'),
      }),
      // Open world: `file` may be a link, which it downloads.
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, _connect, signal) => {
      const [file, csv] = [args.file, args.csv].map(given);
      if (file !== undefined && csv !== undefined) throw new UserInputError('Pass either file or csv, not both.');
      // A remote server doesn't hold whole export archives in memory for anyone who asks.
      const maxBytes = mode === 'local' ? MAX_EXPORT_BYTES : MAX_CONNECTIONS_BYTES;
      const read = async (source: string) => parseConnections((await readSource(source, maxBytes, 'file', { ...sources, signal })).data);
      let found: string | undefined;
      let all: Connection[] | undefined;
      if (file === undefined && csv === undefined) {
        if (localFileDirs === undefined) throw new UserInputError('Pass either file or csv.');
        const exports = await findConnectionsExports(localFileDirs);
        const searched = localFileDirs.join(', ') || 'any folder: local files are disabled';
        if (exports.length === 0) {
          throw new UserInputError(
            `No LinkedIn data export was found in ${searched}. ` +
              `Request one at ${DATA_EXPORT_URL} (choose Connections) and save the zip archive LinkedIn emails you in one of those folders, or pass its path.`,
          );
        }
        // The newest export that has the connections: one requested for other data, such as messages, lacks them.
        for (const path of exports) {
          all = await read(path).catch((error: unknown) => (error instanceof NoConnectionsCsvError ? undefined : Promise.reject(error)));
          if (all) {
            found = path;
            break;
          }
        }
        if (!all) {
          throw new UserInputError(
            `The LinkedIn data export${exports.length > 1 ? 's' : ''} in ${searched} (${exports.join(', ')}) ${exports.length > 1 ? 'have' : 'has'} no Connections.csv. ` +
              `Request your data again at ${DATA_EXPORT_URL}, choose Connections, and save the zip archive LinkedIn emails you in one of those folders.`,
          );
        }
      } else {
        all = file !== undefined ? await read(file) : parseConnections(csv!);
      }
      const query = args.query === undefined ? '' : foldText(args.query);
      const anyOf = (texts: string | string[] | undefined) => [texts ?? []].flat().map(foldText).filter(Boolean);
      const companies = anyOf(args.company);
      const positions = anyOf(args.position);
      const dated = (value: string | undefined) => (value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined);
      /** Whether `value` matches any of the texts, when there are any. */
      const matchesAny = (value: string | undefined, texts: string[], matches: (text: string, term: string) => boolean) => {
        const folded = texts.length > 0 ? foldText(value ?? '') : '';
        return texts.length === 0 || texts.some((text) => matches(folded, text));
      };
      const matches = all.filter(({ name, company, position, email, profileUrl, connectedOn }) => {
        const found =
          !query ||
          matchesWords(foldText(name), query) ||
          [company, position, email, profileUrl].some((field) => field && matchesWordStart(foldText(field), query));
        return (
          found &&
          matchesAny(company, companies, matchesWordStart) &&
          matchesAny(position, positions, matchesWords) &&
          inPeriod(dated(connectedOn), args.connectedAfter, args.connectedBefore)
        );
      });
      // Newest first (the sort is stable); the export is usually in this order already, and undated rows go last.
      const sorted = matches.toSorted((a, b) => (dated(b.connectedOn) ?? '').localeCompare(dated(a.connectedOn) ?? ''));
      const latest = all.map(({ connectedOn }) => dated(connectedOn) ?? '').reduce((newest, date) => (date > newest ? date : newest), '');
      const page = sorted.slice(args.offset, args.offset + args.limit);
      const next = args.offset + page.length;
      const counts = args.companyCounts === undefined ? undefined : countCompanies(matches);
      return {
        file: found,
        total: all.length,
        latestConnectedOn: latest || undefined,
        matched: matches.length,
        offset: args.offset,
        connections: page,
        nextOffset: page.length > 0 && next < matches.length ? next : undefined,
        companies: counts?.slice(0, args.companyCounts),
        companiesTotal: counts?.length,
        withoutCompany: counts && matches.filter((connection) => !connection.company).length,
      };
    },
  );
}

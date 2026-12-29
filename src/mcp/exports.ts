import { UserInputError } from '../errors.js';
import { MissingDataError } from '../linkedin/data-export.js';
import { DamagedZipError } from '../linkedin/zip.js';
import { nonEmpty } from './inputs.js';

/** What reading LinkedIn's data exports, newest first, came to. */
export interface ExportSearch<T> {
  /** The newest export that has what was looked for, and that. */
  found?: { file: string; content: T };
  /** Newer ones, or all when none was found: damaged or incomplete, as when the download was cut off. */
  damaged: string[];
  /** Those that couldn't be read for another reason, which a file only named like an export has too. */
  skipped: Array<{ file: string; reason: string }>;
}

/**
 * Reads the newest of `files` that has what `read` looks for. An export requested for other data lacks it, for which `read`
 * throws a {@link MissingDataError}; one that is damaged or can't be read is passed over too, but noted.
 */
export async function searchExports<T>(files: string[], read: (file: string) => Promise<T>): Promise<ExportSearch<T>> {
  const damaged: string[] = [];
  const skipped: Array<{ file: string; reason: string }> = [];
  for (const file of files) {
    try {
      return { found: { file, content: await read(file) }, damaged, skipped };
    } catch (error) {
      if (error instanceof DamagedZipError) damaged.push(file);
      else if (!(error instanceof UserInputError)) throw error;
      else if (!(error instanceof MissingDataError)) skipped.push({ file, reason: error.message });
    }
  }
  return { damaged, skipped };
}

/** The newer exports, or files named like one, that {@link searchExports} passed over, with why, for the user; undefined when there are none. */
export const unreadableExports = ({ damaged, skipped }: Pick<ExportSearch<unknown>, 'damaged' | 'skipped'>) =>
  nonEmpty([...damaged.map((file) => ({ file, reason: 'The archive is damaged or incomplete: it has to be downloaded from LinkedIn again.' })), ...skipped]);

/** The latest of these ISO 8601 times, which are all in one format, so they sort as text; undefined when there is none. */
export const latest = (times: Array<string | undefined>): string | undefined =>
  times.reduce<string | undefined>((newest, time) => ((time ?? '') > (newest ?? '') ? time : newest), undefined);

/** Where members request their data export. */
export const DATA_EXPORT_URL = 'https://www.linkedin.com/mypreferences/d/download-my-data';

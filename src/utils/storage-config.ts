import { constants } from 'fs';
import { access, lstat, mkdir, realpath } from 'fs/promises';
import { homedir } from 'os';
import { isAbsolute, join, relative, resolve, sep } from 'path';
import { z } from 'zod';

/**
 * Configuration for storage directory resolution
 */
export interface StorageConfig {
  /** Whether to use global user directory instead of project-specific directories */
  useGlobalDirectory: boolean;
  /** Fixed absolute root used by the HTTP/container deployment */
  storageRoot?: string;
}

function hasParentSegment(path: string): boolean {
  return path.split(/[\\/]/).some((segment) => segment === '..' || segment === '.');
}

function normalizeStorageRoot(storageRoot: string): string {
  if (!storageRoot || !isAbsolute(storageRoot) || storageRoot.includes('\0')) {
    throw new Error('AGENTIC_TOOLS_MCP_STORAGE_ROOT must be a non-empty absolute path');
  }
  return resolve(storageRoot);
}

/**
 * Parse command-line arguments to determine storage configuration
 */
export function parseCommandLineArgs(): StorageConfig {
  const args = process.argv.slice(2);
  const storageRoot = process.env.AGENTIC_TOOLS_MCP_STORAGE_ROOT;
  const useGlobalDirectory = args.includes('--claude');

  if (storageRoot !== undefined) {
    if (useGlobalDirectory) {
      throw new Error('--claude cannot be combined with AGENTIC_TOOLS_MCP_STORAGE_ROOT');
    }
    return {
      useGlobalDirectory: false,
      storageRoot: normalizeStorageRoot(storageRoot)
    };
  }

  return {
    useGlobalDirectory
  };
}

/**
 * Get the global storage directory path
 * - Windows: C:\Users\{username}\.agentic-tools-mcp\
 * - macOS/Linux: ~/.agentic-tools-mcp/
 */
export function getGlobalStorageDirectory(): string {
  const userHome = homedir();
  return join(userHome, '.agentic-tools-mcp');
}

/**
 * Resolve and validate the actual working directory based on configuration
 *
 * Fixed-root mode accepts only the configured root. The realpath check also
 * prevents a supplied path from escaping through a symlink.
 */
export async function resolveWorkingDirectory(
  providedPath: string | undefined,
  config: StorageConfig
): Promise<string> {
  if (config.storageRoot) {
    if (!isAbsolute(config.storageRoot) || config.storageRoot.includes('\0')) {
      throw new Error('Fixed storage root must be an absolute path');
    }
    const root = resolve(config.storageRoot);

    if (providedPath !== undefined) {
      if (
        typeof providedPath !== 'string' ||
        providedPath.length === 0 ||
        !isAbsolute(providedPath) ||
        hasParentSegment(providedPath) ||
        resolve(providedPath) !== root
      ) {
        throw new Error('workingDirectory must be the configured fixed storage root');
      }
    }

    const [rootRealPath, providedRealPath] = await Promise.all([
      realpath(root),
      realpath(providedPath === undefined ? root : providedPath)
    ]);

    if (providedRealPath !== rootRealPath) {
      throw new Error('workingDirectory resolves outside the fixed storage root');
    }

    return rootRealPath;
  }

  if (config.useGlobalDirectory) {
    return getGlobalStorageDirectory();
  }

  if (providedPath === undefined) {
    throw new Error('workingDirectory is required in project-specific storage mode');
  }

  return providedPath;
}

/**
 * Reject symlinked or non-directory components in the fixed storage layout.
 */
export async function assertFixedStorageLayout(
  root: string,
  config: StorageConfig
): Promise<void> {
  if (!config.storageRoot) return;

  const base = join(root, '.agentic-tools-mcp');
  for (const directory of [base, join(base, 'tasks'), join(base, 'memories')]) {
    try {
      const info = await lstat(directory);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error('Fixed storage components must be real directories');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await mkdir(directory);
    }

    const realDirectory = await realpath(directory);
    const relativeDirectory = relative(root, realDirectory);
    if (
      relativeDirectory === '..' ||
      relativeDirectory.startsWith(`..${sep}`) ||
      isAbsolute(relativeDirectory)
    ) {
      throw new Error('Fixed storage component resolves outside the storage root');
    }
  }
}

/**
 * Verify that the fixed root exists and is readable, writable, and searchable.
 */
export async function validateStorageRoot(config: StorageConfig): Promise<string> {
  if (!config.storageRoot) {
    throw new Error('HTTP mode requires AGENTIC_TOOLS_MCP_STORAGE_ROOT');
  }

  const root = await resolveWorkingDirectory(undefined, config);
  await access(root, constants.R_OK | constants.W_OK | constants.X_OK);
  return root;
}

/**
 * Get the workingDirectory schema for the selected storage mode.
 */
export function getWorkingDirectorySchema(config: StorageConfig) {
  const description = getWorkingDirectoryDescription(config);
  if (config.storageRoot) {
    return z.string().optional().default(config.storageRoot).describe(description);
  }
  return z.string().describe(description);
}

/**
 * Get updated parameter description for workingDirectory that includes storage mode behavior
 */
export function getWorkingDirectoryDescription(config: StorageConfig): string {
  if (config.storageRoot) {
    return 'The fixed shared storage root. Omit this parameter to use the configured root. If supplied, it must be the exact absolute configured root; relative paths, parent segments, other directories, and symlink escapes are rejected.';
  }

  const baseDescription = 'The full absolute path to the working directory where data is stored. MUST be an absolute path, never relative. Windows: "C:\\Users\\username\\project" or "D:\\projects\\my-app". Unix/Linux/macOS: "/home/username/project" or "/Users/username/project". Do NOT use: ".", "..", "~", "./folder", "../folder" or any relative paths. Ensure the path exists and is accessible before calling this tool.';

  if (config.useGlobalDirectory) {
    return baseDescription + ' NOTE: Server started with --claude flag, so this parameter is ignored and a global user directory is used instead.';
  }

  return baseDescription + ' NOTE: When server is started with --claude flag, this parameter is ignored and a global user directory is used instead.';
}

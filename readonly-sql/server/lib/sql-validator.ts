/**
 * SQL Query Validator
 *
 * Validates SQL queries to ensure they are read-only and safe to execute.
 */

/**
 * List of SQL keywords that indicate write operations.
 * These should be blocked to ensure read-only access.
 */
const WRITE_KEYWORDS = [
  // Data modification
  "INSERT",
  "UPDATE",
  "DELETE",
  "TRUNCATE",
  "MERGE",
  "UPSERT",
  // Schema modification
  "CREATE",
  "ALTER",
  "DROP",
  "RENAME",
  // Transaction control
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT",
  // Permission/security
  "GRANT",
  "REVOKE",
  // Database operations
  "BACKUP",
  "RESTORE",
  // Procedural
  "EXEC",
  "EXECUTE",
  "CALL",
];

/**
 * Patterns that might indicate dangerous SQL constructs
 */
const DANGEROUS_PATTERNS = [
  /;\s*(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE)/i,
  /INTO\s+OUTFILE/i,
  /INTO\s+DUMPFILE/i,
  /LOAD_FILE/i,
  /\bXP_CMDSHELL\b/i,
];

/**
 * The only statement types a read-only query may start with. Anything else
 * (END, SET, DO, COPY, ...) can end the read-only transaction or switch it to
 * read-write, so it is rejected even though it contains no write keyword.
 */
const ALLOWED_FIRST_KEYWORDS = new Set([
  "SELECT",
  "WITH",
  "VALUES",
  "TABLE",
  "SHOW",
  "EXPLAIN",
  "DESCRIBE",
  "DESC",
]);

export interface ValidationResult {
  isValid: boolean;
  errors: string[];
}

const IDENT_CHAR = /[A-Za-z0-9_$\u0080-\uffff]/;
const DOLLAR_TAG = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/;

/**
 * Replaces comments, string literals, quoted identifiers and dollar-quoted
 * strings with spaces in a single left-to-right pass, following PostgreSQL's
 * lexical rules (nested block comments, E'' backslash escapes, `$` inside
 * identifiers). Doing this in one pass matters: stripping comments before
 * literals (or the reverse) lets `'--'` or `E'\''` hide the rest of the query
 * from the checks while the server still executes it.
 *
 * Returns null when a comment or literal is left unterminated.
 */
function sanitizeQuery(query: string): string | null {
  let result = "";
  let i = 0;
  const n = query.length;

  while (i < n) {
    const char = query[i];
    const next = query[i + 1];

    if (char === "-" && next === "-") {
      while (i < n && query[i] !== "\n") i++;
      result += " ";
      continue;
    }

    if (char === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (query[i] === "/" && query[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (query[i] === "*" && query[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      if (depth > 0) return null;
      result += " ";
      continue;
    }

    if (char === "'") {
      const prev = query[i - 1];
      const beforePrev = query[i - 2];
      const escapeString =
        (prev === "E" || prev === "e") &&
        (beforePrev === undefined || !IDENT_CHAR.test(beforePrev));
      i++;
      let closed = false;
      while (i < n) {
        if (escapeString && query[i] === "\\") {
          i += 2;
        } else if (query[i] === "'") {
          if (query[i + 1] === "'") {
            i += 2;
          } else {
            i++;
            closed = true;
            break;
          }
        } else {
          i++;
        }
      }
      if (!closed) return null;
      result += " ";
      continue;
    }

    if (char === '"') {
      i++;
      let closed = false;
      while (i < n) {
        if (query[i] === '"') {
          if (query[i + 1] === '"') {
            i += 2;
          } else {
            i++;
            closed = true;
            break;
          }
        } else {
          i++;
        }
      }
      if (!closed) return null;
      result += " ";
      continue;
    }

    if (char === "$" && (i === 0 || !IDENT_CHAR.test(query[i - 1]))) {
      const tag = DOLLAR_TAG.exec(query.substring(i))?.[0];
      if (tag) {
        const closeIndex = query.indexOf(tag, i + tag.length);
        if (closeIndex === -1) return null;
        i = closeIndex + tag.length;
        result += " ";
        continue;
      }
    }

    result += char;
    i++;
  }

  return result;
}

/**
 * Validates if a SQL query is safe for read-only execution.
 *
 * @param query - The SQL query to validate
 * @returns ValidationResult with isValid flag and any error messages
 */
export function validateReadOnlyQuery(query: string): ValidationResult {
  const errors: string[] = [];

  // Check if query is undefined, null, or not a string
  if (query === undefined || query === null) {
    errors.push("Query cannot be undefined or null");
    return { isValid: false, errors };
  }

  if (typeof query !== "string") {
    errors.push("Query must be a string");
    return { isValid: false, errors };
  }

  const normalizedQuery = query.trim();

  if (!normalizedQuery) {
    errors.push("Query cannot be empty");
    return { isValid: false, errors };
  }

  // Strip comments and literals so keywords inside them are ignored.
  const sanitized = sanitizeQuery(normalizedQuery);
  if (sanitized === null) {
    errors.push("Query contains an unterminated comment or string literal.");
    return { isValid: false, errors };
  }

  const statements = sanitized.split(";").filter((s) => s.trim());

  if (statements.length === 0) {
    errors.push("Query cannot be empty");
    return { isValid: false, errors };
  }

  for (const statement of statements) {
    const trimmedStatement = statement.trim();

    // Get the first word of the statement (the command)
    const firstWord = trimmedStatement
      .replace(/^[\s(]+/, "")
      .split(/[\s(]+/)[0]
      .toUpperCase();

    // Check if the first word is a write operation
    if (WRITE_KEYWORDS.includes(firstWord)) {
      errors.push(
        `Query contains prohibited operation: ${firstWord}. Only SELECT and other read-only operations are allowed.`,
      );
    } else if (!ALLOWED_FIRST_KEYWORDS.has(firstWord)) {
      errors.push(
        `Query contains unsupported statement type: ${firstWord || "(empty)"}. Only ${[...ALLOWED_FIRST_KEYWORDS].join(", ")} statements are allowed.`,
      );
    }

    // Additional check for write keywords anywhere in the query
    // (could be in subqueries or CTEs)
    for (const keyword of WRITE_KEYWORDS) {
      const regex = new RegExp(`\\b${keyword}\\b`, "i");
      if (regex.test(trimmedStatement)) {
        errors.push(
          `Query contains prohibited keyword: ${keyword}. Only read-only operations are allowed.`,
        );
        break; // Only report once per statement
      }
    }

    // Check for dangerous patterns
    for (const pattern of DANGEROUS_PATTERNS) {
      if (pattern.test(trimmedStatement)) {
        errors.push(
          `Query contains potentially dangerous pattern that is not allowed.`,
        );
        break;
      }
    }
  }

  return {
    isValid: errors.length === 0,
    errors,
  };
}

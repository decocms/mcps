/**
 * Tests for SQL Query Validator
 *
 * Run with: bun test
 */

import { describe, test, expect } from "bun:test";
import { validateReadOnlyQuery } from "../sql-validator.ts";

describe("SQL Validator", () => {
  describe("Valid Read-Only Queries", () => {
    test("should allow simple SELECT query", () => {
      const result = validateReadOnlyQuery("SELECT * FROM users");
      expect(result.isValid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    test("should allow SELECT with WHERE clause", () => {
      const result = validateReadOnlyQuery(
        "SELECT id, name FROM users WHERE active = true",
      );
      expect(result.isValid).toBe(true);
    });

    test("should allow SELECT with JOIN", () => {
      const result = validateReadOnlyQuery(`
        SELECT u.name, o.total 
        FROM users u 
        JOIN orders o ON u.id = o.user_id
      `);
      expect(result.isValid).toBe(true);
    });

    test("should allow SELECT with aggregation", () => {
      const result = validateReadOnlyQuery(
        "SELECT COUNT(*), AVG(price) FROM products GROUP BY category",
      );
      expect(result.isValid).toBe(true);
    });

    test("should allow CTE (WITH clause)", () => {
      const result = validateReadOnlyQuery(`
        WITH monthly_sales AS (
          SELECT DATE_TRUNC('month', created_at) as month, SUM(total) as sales
          FROM orders
          GROUP BY month
        )
        SELECT * FROM monthly_sales
      `);
      expect(result.isValid).toBe(true);
    });

    test("should allow EXPLAIN", () => {
      const result = validateReadOnlyQuery("EXPLAIN SELECT * FROM users");
      expect(result.isValid).toBe(true);
    });

    test("should allow SHOW commands", () => {
      const result = validateReadOnlyQuery("SHOW TABLES");
      expect(result.isValid).toBe(true);
    });

    test("should allow DESCRIBE", () => {
      const result = validateReadOnlyQuery("DESCRIBE users");
      expect(result.isValid).toBe(true);
    });

    test("should allow query with comments", () => {
      const result = validateReadOnlyQuery(`
        -- This is a comment
        SELECT * FROM users /* inline comment */
        WHERE id = 1
      `);
      expect(result.isValid).toBe(true);
    });
  });

  describe("Invalid Write Queries", () => {
    test("should reject INSERT", () => {
      const result = validateReadOnlyQuery(
        "INSERT INTO users (name) VALUES ('John')",
      );
      expect(result.isValid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.errors[0]).toContain("INSERT");
    });

    test("should reject UPDATE", () => {
      const result = validateReadOnlyQuery(
        'UPDATE users SET name = "John" WHERE id = 1',
      );
      expect(result.isValid).toBe(false);
      expect(result.errors[0]).toContain("UPDATE");
    });

    test("should reject DELETE", () => {
      const result = validateReadOnlyQuery("DELETE FROM users WHERE id = 1");
      expect(result.isValid).toBe(false);
      expect(result.errors[0]).toContain("DELETE");
    });

    test("should reject DROP TABLE", () => {
      const result = validateReadOnlyQuery("DROP TABLE users");
      expect(result.isValid).toBe(false);
      expect(result.errors[0]).toContain("DROP");
    });

    test("should reject CREATE TABLE", () => {
      const result = validateReadOnlyQuery("CREATE TABLE test (id INT)");
      expect(result.isValid).toBe(false);
      expect(result.errors[0]).toContain("CREATE");
    });

    test("should reject ALTER TABLE", () => {
      const result = validateReadOnlyQuery(
        "ALTER TABLE users ADD COLUMN age INT",
      );
      expect(result.isValid).toBe(false);
      expect(result.errors[0]).toContain("ALTER");
    });

    test("should reject TRUNCATE", () => {
      const result = validateReadOnlyQuery("TRUNCATE TABLE users");
      expect(result.isValid).toBe(false);
      expect(result.errors[0]).toContain("TRUNCATE");
    });

    test("should reject GRANT", () => {
      const result = validateReadOnlyQuery("GRANT ALL ON users TO user1");
      expect(result.isValid).toBe(false);
      expect(result.errors[0]).toContain("GRANT");
    });

    test("should reject REVOKE", () => {
      const result = validateReadOnlyQuery("REVOKE ALL ON users FROM user1");
      expect(result.isValid).toBe(false);
      expect(result.errors[0]).toContain("REVOKE");
    });
  });

  describe("Multiple Statements", () => {
    test("should allow multiple SELECT statements", () => {
      const result = validateReadOnlyQuery(`
        SELECT * FROM users;
        SELECT * FROM orders;
      `);
      expect(result.isValid).toBe(true);
    });

    test("should reject if any statement is a write operation", () => {
      const result = validateReadOnlyQuery(`
        SELECT * FROM users;
        DELETE FROM users WHERE id = 1;
      `);
      expect(result.isValid).toBe(false);
    });
  });

  describe("Edge Cases", () => {
    test("should reject undefined query", () => {
      const result = validateReadOnlyQuery(undefined as any);
      expect(result.isValid).toBe(false);
      expect(result.errors[0]).toContain("undefined or null");
    });

    test("should reject null query", () => {
      const result = validateReadOnlyQuery(null as any);
      expect(result.isValid).toBe(false);
      expect(result.errors[0]).toContain("undefined or null");
    });

    test("should reject non-string query (number)", () => {
      const result = validateReadOnlyQuery(123 as any);
      expect(result.isValid).toBe(false);
      expect(result.errors[0]).toContain("must be a string");
    });

    test("should reject non-string query (object)", () => {
      const result = validateReadOnlyQuery({
        query: "SELECT * FROM users",
      } as any);
      expect(result.isValid).toBe(false);
      expect(result.errors[0]).toContain("must be a string");
    });

    test("should reject non-string query (array)", () => {
      const result = validateReadOnlyQuery(["SELECT * FROM users"] as any);
      expect(result.isValid).toBe(false);
      expect(result.errors[0]).toContain("must be a string");
    });

    test("should reject empty query", () => {
      const result = validateReadOnlyQuery("");
      expect(result.isValid).toBe(false);
      expect(result.errors[0]).toContain("empty");
    });

    test("should reject whitespace-only query", () => {
      const result = validateReadOnlyQuery("   \n  \t  ");
      expect(result.isValid).toBe(false);
    });

    test("should handle queries with write keywords in comments", () => {
      // Comments should be ignored, so this should pass
      const result = validateReadOnlyQuery(`
        -- DELETE is mentioned in this comment
        /* INSERT is here too */
        SELECT * FROM users
      `);
      expect(result.isValid).toBe(true);
    });

    test("should handle lowercase keywords", () => {
      const result = validateReadOnlyQuery("select * from users");
      expect(result.isValid).toBe(true);
    });

    test("should handle mixed case keywords", () => {
      const result = validateReadOnlyQuery("SeLeCt * FrOm users");
      expect(result.isValid).toBe(true);
    });
  });

  describe("Subqueries", () => {
    test("should allow SELECT with subquery", () => {
      const result = validateReadOnlyQuery(`
        SELECT * FROM users 
        WHERE id IN (SELECT user_id FROM orders WHERE total > 100)
      `);
      expect(result.isValid).toBe(true);
    });

    test("should reject subquery with write operation", () => {
      const result = validateReadOnlyQuery(`
        SELECT * FROM users 
        WHERE id IN (DELETE FROM orders WHERE total > 100)
      `);
      expect(result.isValid).toBe(false);
    });
  });

  describe("String Literals - Should Not Trigger False Positives", () => {
    test("should allow SELECT with write keyword in single-quoted string", () => {
      const result = validateReadOnlyQuery(
        "SELECT 'INSERT INTO users' as msg FROM orders",
      );
      expect(result.isValid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    test("should allow SELECT with multiple write keywords in string", () => {
      const result = validateReadOnlyQuery(
        "SELECT 'DELETE FROM users; DROP TABLE orders' as danger FROM logs",
      );
      expect(result.isValid).toBe(true);
    });

    test("should allow SELECT with escaped single quotes in string", () => {
      const result = validateReadOnlyQuery(
        "SELECT 'It''s an INSERT statement' as msg FROM logs",
      );
      expect(result.isValid).toBe(true);
    });

    test("should allow SELECT with write keyword in double-quoted identifier", () => {
      const result = validateReadOnlyQuery(
        'SELECT "DELETE" as column_name FROM metadata',
      );
      expect(result.isValid).toBe(true);
    });

    test("should allow SELECT with write keyword in dollar-quoted string", () => {
      const result = validateReadOnlyQuery(
        "SELECT $$INSERT INTO users VALUES ('test')$$ as query FROM history",
      );
      expect(result.isValid).toBe(true);
    });

    test("should allow SELECT with write keyword in tagged dollar-quoted string", () => {
      const result = validateReadOnlyQuery(
        "SELECT $tag$DELETE FROM users WHERE id = 1$tag$ as sql FROM logs",
      );
      expect(result.isValid).toBe(true);
    });

    test("should allow complex query with mixed string types and keywords", () => {
      const result = validateReadOnlyQuery(`
        SELECT 
          'INSERT is here' as single_quote,
          "UPDATE" as identifier,
          $$DROP TABLE users$$ as dollar_quote
        FROM system_info
        WHERE description = 'Contains DELETE keyword'
      `);
      expect(result.isValid).toBe(true);
    });

    test("should still reject actual write operations after string literals", () => {
      const result = validateReadOnlyQuery(`
        SELECT 'This is safe: INSERT' as msg FROM users;
        DELETE FROM logs WHERE old = true
      `);
      expect(result.isValid).toBe(false);
      expect(result.errors[0]).toContain("DELETE");
    });

    test("should allow nested dollar quotes with keywords", () => {
      const result = validateReadOnlyQuery(
        "SELECT $outer$Text with $$nested DELETE$$ inside$outer$ FROM docs",
      );
      expect(result.isValid).toBe(true);
    });

    test("should allow string with semicolon and write keyword", () => {
      const result = validateReadOnlyQuery(
        "SELECT 'multiple; INSERT INTO table;' as sql_example FROM examples",
      );
      expect(result.isValid).toBe(true);
    });
  });
  describe("Read-only transaction escapes", () => {
    const rejected = [
      ["END followed by a DO block", "END; DO $$ BEGIN PERFORM 1; END $$"],
      ["SET TRANSACTION READ WRITE", "SET TRANSACTION READ WRITE; SELECT 1"],
      ["SELECT then END", "SELECT 1; END"],
      ["ABORT", "SELECT 1; ABORT"],
      ["BEGIN", "SELECT 1; BEGIN"],
      [
        "SET SESSION CHARACTERISTICS",
        "SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE",
      ],
      ["DO block", "DO $$ BEGIN PERFORM 1; END $$"],
      ["COPY", "COPY (SELECT 1) TO PROGRAM 'id'"],
      ["VACUUM", "VACUUM users"],
      [
        "comment marker inside a string hides the rest of the line",
        "SELECT 'x--'; END; DO $$ BEGIN PERFORM 1; END $$",
      ],
      ["block comment opener inside a string", "SELECT '/*'; END; SELECT '*/'"],
      [
        "backslash-escaped quote in an E string",
        "SELECT E'\\''; END; SELECT E'a'",
      ],
      ["dollar sign inside an identifier", "SELECT x$a$; END; SELECT $a$"],
      ["unterminated string", "SELECT 'abc"],
      ["unterminated block comment", "SELECT 1 /* abc"],
      ["unterminated dollar quote", "SELECT $$abc"],
    ] as const;

    for (const [name, query] of rejected) {
      test(`should reject ${name}`, () => {
        expect(validateReadOnlyQuery(query).isValid).toBe(false);
      });
    }

    test("should treat nested block comments like PostgreSQL does", () => {
      expect(validateReadOnlyQuery("SELECT 1 /* /* */ ; END; */").isValid).toBe(
        true,
      );
    });

    test("should still allow CASE ... END expressions", () => {
      const result = validateReadOnlyQuery(
        "SELECT CASE WHEN a > 1 THEN 'x' ELSE 'y' END FROM t",
      );
      expect(result.isValid).toBe(true);
    });

    test("should still allow comment markers and escapes inside strings", () => {
      expect(
        validateReadOnlyQuery("SELECT '--', '/*', E'\\'it', 'a''b' FROM t")
          .isValid,
      ).toBe(true);
    });

    test("should still allow a parenthesised first select", () => {
      expect(validateReadOnlyQuery("(SELECT 1) UNION (SELECT 2)").isValid).toBe(
        true,
      );
    });

    test("should still allow VALUES and TABLE statements", () => {
      expect(validateReadOnlyQuery("VALUES (1), (2)").isValid).toBe(true);
      expect(validateReadOnlyQuery("TABLE users").isValid).toBe(true);
    });
  });
});

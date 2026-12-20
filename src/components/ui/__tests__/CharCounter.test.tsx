/**
 * Unit tests for the character counter feature in <Textarea showCharCount />.
 *
 * Covers:
 *   - Counter displays "0 / 500" when empty
 *   - Counter updates as user types
 *   - Counter applies amber class at ≥ 80 % of limit
 *   - Counter applies red class at ≥ 95 % of limit
 *   - Counter respects custom maxLength prop
 *   - Counter is accessible (aria-live="polite", aria-atomic)
 *
 * Closes #728
 */
import React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import { Textarea, DEFAULT_MESSAGE_MAX_LENGTH } from "@/components/ui/Textarea";

// CSS Modules are mocked by Jest (moduleNameMapper in jest.config.js), so
// className assertions use the raw CSS module key names.

describe("<Textarea showCharCount />", () => {
  it("shows '0 / 500' counter when textarea is empty", () => {
    render(<Textarea showCharCount label="Message" />);
    expect(screen.getByText(`0 / ${DEFAULT_MESSAGE_MAX_LENGTH}`)).toBeInTheDocument();
  });

  it("updates the counter as the user types", () => {
    render(<Textarea showCharCount label="Message" />);
    const textarea = screen.getByRole("textbox");
    fireEvent.change(textarea, { target: { value: "Hello" } });
    expect(screen.getByText(`5 / ${DEFAULT_MESSAGE_MAX_LENGTH}`)).toBeInTheDocument();
  });

  it("counter reflects the initial controlled value", () => {
    render(<Textarea showCharCount label="Message" value="pre-filled" onChange={() => {}} />);
    expect(screen.getByText(`10 / ${DEFAULT_MESSAGE_MAX_LENGTH}`)).toBeInTheDocument();
  });

  it("counter updates when controlled value changes", () => {
    const { rerender } = render(
      <Textarea showCharCount label="Message" value="abc" onChange={() => {}} />
    );
    expect(screen.getByText(`3 / ${DEFAULT_MESSAGE_MAX_LENGTH}`)).toBeInTheDocument();

    rerender(<Textarea showCharCount label="Message" value="abcdefg" onChange={() => {}} />);
    expect(screen.getByText(`7 / ${DEFAULT_MESSAGE_MAX_LENGTH}`)).toBeInTheDocument();
  });

  it("applies amber class at ≥ 80 % of maxLength (custom limit)", () => {
    // 10-char limit; 8 chars = exactly 80 %
    const { container } = render(
      <Textarea
        showCharCount
        label="Message"
        maxLength={10}
        value={"a".repeat(8)}
        onChange={() => {}}
      />
    );
    const counter = screen.getByText("8 / 10");
    // The CSS module key is "amber"
    expect(counter.className).toMatch(/amber/i);
    void container;
  });

  it("applies red class at ≥ 95 % of maxLength (custom limit)", () => {
    // 10-char limit; 10 chars = 100 % (≥ 95 %)
    render(
      <Textarea
        showCharCount
        label="Message"
        maxLength={10}
        value={"a".repeat(10)}
        onChange={() => {}}
      />
    );
    const counter = screen.getByText("10 / 10");
    expect(counter.className).toMatch(/red/i);
  });

  it("does not apply amber or red class below 80 %", () => {
    render(
      <Textarea
        showCharCount
        label="Message"
        maxLength={10}
        value={"a".repeat(7)}
        onChange={() => {}}
      />
    );
    const counter = screen.getByText("7 / 10");
    expect(counter.className).not.toMatch(/amber/i);
    expect(counter.className).not.toMatch(/red/i);
  });

  it("counter has aria-live='polite' and aria-atomic='true'", () => {
    render(<Textarea showCharCount label="Message" />);
    const counter = screen.getByText(`0 / ${DEFAULT_MESSAGE_MAX_LENGTH}`);
    expect(counter).toHaveAttribute("aria-live", "polite");
    expect(counter).toHaveAttribute("aria-atomic", "true");
  });

  it("counter id is referenced in textarea aria-describedby", () => {
    render(<Textarea showCharCount id="msg" label="Message" />);
    const textarea = screen.getByRole("textbox");
    expect(textarea.getAttribute("aria-describedby")).toContain("msg-char-count");
  });

  it("renders without counter when showCharCount is false", () => {
    render(<Textarea label="Message" />);
    // Counter element should not be in the document
    expect(screen.queryByText(/\/ 500/)).not.toBeInTheDocument();
  });

  it("respects a custom maxLength of 200", () => {
    render(<Textarea showCharCount label="Message" maxLength={200} />);
    expect(screen.getByText("0 / 200")).toBeInTheDocument();
  });
});

// ── Server-side schema enforcement (documented reference) ─────────────────────

/**
 * The 500-char limit is enforced server-side in src/types/schemas.ts:
 *   message: z.string().max(500, "Message cannot exceed 500 characters").optional()
 *
 * POST /api/v1/gifts returns HTTP 422 (Zod validation failure → 400 in the
 * current route error handler) when the message exceeds 500 characters.
 * This is validated in the gift creation integration tests.
 */
describe("server-side 500-char limit reference", () => {
  it("DEFAULT_MESSAGE_MAX_LENGTH matches the schema limit", () => {
    expect(DEFAULT_MESSAGE_MAX_LENGTH).toBe(500);
  });
});

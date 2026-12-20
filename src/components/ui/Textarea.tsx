"use client";

import { clsx } from "clsx";
import { forwardRef, useEffect, useRef, useState } from "react";
import styles from "./CharCounter.module.css";

/**
 * Default maximum character length for a gift message.
 * Matches the server-side Zod schema in src/types/schemas.ts.
 * Override with the `maxLength` prop.
 */
export const DEFAULT_MESSAGE_MAX_LENGTH = 500;

interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  label?: string;
  error?: string;
  hint?: string;
  /**
   * When true, displays a live character counter below the textarea.
   * The counter turns amber at 80 % and red at 95 % of maxLength.
   * Colour transitions respect `prefers-reduced-motion`.
   */
  showCharCount?: boolean;
}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ label, error, hint, id, className, showCharCount, onChange, ...props }, ref) => {
    const textareaId = id ?? label?.toLowerCase().replace(/\s+/g, "-");

    // Track the current character count for the counter display.
    // We read the initial value from props.value or props.defaultValue.
    const initialValue =
      typeof props.value === "string"
        ? props.value
        : typeof props.defaultValue === "string"
          ? props.defaultValue
          : "";

    const [charCount, setCharCount] = useState(initialValue.length);

    // Keep charCount in sync when props.value is controlled externally.
    useEffect(() => {
      if (typeof props.value === "string") {
        setCharCount(props.value.length);
      }
    }, [props.value]);

    const maxLen =
      typeof props.maxLength === "number" && props.maxLength > 0
        ? props.maxLength
        : DEFAULT_MESSAGE_MAX_LENGTH;

    const pct = (charCount / maxLen) * 100;
    const counterState: "default" | "amber" | "red" =
      pct >= 95 ? "red" : pct >= 80 ? "amber" : "default";

    // Build the aria-describedby chain: counter always, then hint or error.
    const counterId = showCharCount ? `${textareaId}-char-count` : undefined;
    let describedBy: string | undefined;
    if (error) {
      describedBy = counterId ? `${counterId} ${textareaId}-error` : `${textareaId}-error`;
    } else if (hint) {
      describedBy = counterId ? `${counterId} ${textareaId}-hint` : `${textareaId}-hint`;
    } else if (counterId) {
      describedBy = counterId;
    }

    function handleChange(e: React.ChangeEvent<HTMLTextAreaElement>) {
      setCharCount(e.target.value.length);
      onChange?.(e);
    }

    return (
      <div className="input-group">
        {label && (
          <label className="input-label" htmlFor={textareaId}>
            {label}
          </label>
        )}
        <textarea
          ref={ref}
          id={textareaId}
          className={clsx("input", error && "input--error", className)}
          aria-invalid={!!error}
          aria-describedby={describedBy}
          onChange={handleChange}
          maxLength={props.maxLength ?? (showCharCount ? maxLen : undefined)}
          {...props}
        />

        {showCharCount && (
          <span
            id={counterId}
            className={clsx(styles.charCounter, {
              [styles.amber]: counterState === "amber",
              [styles.red]: counterState === "red",
            })}
            aria-live="polite"
            aria-atomic="true"
          >
            {charCount} / {maxLen}
          </span>
        )}

        {hint && !error && (
          <span
            id={`${textareaId}-hint`}
            className="input-error-msg"
            style={{ color: "var(--color-text-muted)" }}
          >
            {hint}
          </span>
        )}
        {error && (
          <span id={`${textareaId}-error`} className="input-error-msg" role="alert">
            {error}
          </span>
        )}
      </div>
    );
  }
);

Textarea.displayName = "Textarea";

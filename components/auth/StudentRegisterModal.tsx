"use client";

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertCircle, ArrowRight, BadgeCheck, Loader2, RefreshCw } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Field, SelectField } from "@/components/ui/Field";
import { btn } from "@/components/ui/styles";
import { clearStudentRegistration, getRegisteredStudent, registerStudent } from "@/lib/auth/session";
import { getOAuthErrorMessage } from "@/lib/auth/oauth-errors";
import { api, ApiError } from "@/lib/client/api";
import { registrableEvents, upcomingRegistrations } from "@/lib/attendance/schedule";
import { useEvents } from "@/lib/client/events";
import { formatDateTime, formatDay } from "@/lib/format";
import {
  YEAR_LEVELS,
  deriveMajorFromSection,
  fieldErrors,
  isKnownSection,
  sectionsForYear,
  studentProfileInputSchema,
  yearLevelForSection,
} from "@/lib/validation";

interface StudentRegisterModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: () => void;
  /** Open the pass after saving. Off when editing from the pass page itself. */
  goToPass?: boolean;
  /** Where Google OAuth should redirect back to after authentication. */
  returnTo?: "/" | "/student/qr";
  /** Optional `?oauth_error=` code passed back from the Google callback redirect. */
  initialOAuthError?: string | null;
}

interface GoogleSessionUser {
  email: string;
  firstName: string;
  lastName: string;
}

const DRAFT_STORAGE_KEY = "ba_student_register_draft";

function saveDraft(draft: { firstName: string; lastName: string; studentIdNumber: string; section: string; eventId: string }) {
  try {
    sessionStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
  } catch {}
}

function takeDraft(): Partial<{ firstName: string; lastName: string; studentIdNumber: string; section: string; eventId: string }> | null {
  try {
    const raw = sessionStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(DRAFT_STORAGE_KEY);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      firstName: typeof parsed.firstName === "string" ? parsed.firstName : undefined,
      lastName: typeof parsed.lastName === "string" ? parsed.lastName : undefined,
      studentIdNumber: typeof parsed.studentIdNumber === "string" ? parsed.studentIdNumber : undefined,
      section: typeof parsed.section === "string" ? parsed.section : undefined,
      eventId: typeof parsed.eventId === "string" ? parsed.eventId : undefined,
    };
  } catch {
    return null;
  }
}

function clearDraft() {
  try {
    sessionStorage.removeItem(DRAFT_STORAGE_KEY);
  } catch {}
}

function normalizeStudentId(raw: string): string {
  const upper = raw.trim().toUpperCase();
  if (upper.endsWith("-BA")) return upper;
  const digitsOnly = upper.replace(/[\s-]+/g, "");
  if (/^\d{10}$/.test(digitsOnly)) return digitsOnly;
  return upper;
}

function GoogleMark() {
  return (
    <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"
      />
      <path
        fill="#FBBC05"
        d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"
      />
      <path
        fill="#EA4335"
        d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"
      />
    </svg>
  );
}

type FieldKey = "firstName" | "lastName" | "studentIdNumber" | "section" | "eventId";
type Values = Record<FieldKey, string>;
type Errors = Partial<Record<FieldKey | "email" | "form", string>>;

/**
 * Same rules as the pass API (see `studentProfileInputSchema`), after normalizing
 * the student ID. `openEventIds` is null while the event list is loading.
 */
function validateValues(vals: Values, openEventIds: Set<string> | null, hasVerifiedEmail: boolean): Errors {
  const result = studentProfileInputSchema.safeParse({
    ...vals,
    studentIdNumber: normalizeStudentId(vals.studentIdNumber),
  });
  const errs: Errors = result.success ? {} : fieldErrors(result.error);
  if (!hasVerifiedEmail) {
    errs.email = "Sign in with your @ua.edu.ph Google account to continue.";
  }
  if (!errs.eventId && openEventIds && !openEventIds.has(vals.eventId)) {
    errs.eventId = "This event is no longer open for attendance. Choose another.";
  }
  return errs;
}

export function StudentRegisterModal({
  isOpen,
  onClose,
  onSuccess,
  goToPass = true,
  returnTo = "/",
  initialOAuthError = null,
}: StudentRegisterModalProps) {
  const router = useRouter();
  const googleBtnRef = useRef<HTMLAnchorElement>(null);
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [studentIdNumber, setStudentIdNumber] = useState("");
  const [savedEmail, setSavedEmail] = useState("");
  const [section, setSection] = useState("");
  const [eventId, setEventId] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isEdit, setIsEdit] = useState(false);
  /** The student ID is already registered and the name and email match: offer to restore it on this device. */
  const [restoreOffer, setRestoreOffer] = useState(false);

  const [googleUser, setGoogleUser] = useState<GoogleSessionUser | null | undefined>(undefined);
  const [oauthConfigured, setOAuthConfigured] = useState(true);
  const [redirectingToGoogle, setRedirectingToGoogle] = useState(false);

  const { events, error: eventsError, reload: reloadEvents } = useEvents(isOpen);
  const eventOptions = useMemo(() => (events ? registrableEvents(events) : null), [events]);
  const openEventIds = useMemo(() => (eventOptions ? new Set(eventOptions.map((e) => e.id)) : null), [eventOptions]);
  /** Published events whose registration hasn't opened yet; shown, but not selectable. */
  const comingSoon = useMemo(() => (events ? upcomingRegistrations(events) : []), [events]);
  // With only one event open there is nothing to choose: select it.
  const chosenEvent = eventId || (eventOptions?.length === 1 ? eventOptions[0].id : "");

  // Warm the student pass route while the person fills in their details.
  useEffect(() => {
    if (isOpen && goToPass) router.prefetch("/student/qr");
  }, [isOpen, goToPass, router]);

  // Prefill when the dialog opens over an existing registration or after returning from Google OAuth.
  const [wasOpen, setWasOpen] = useState(false);
  if (isOpen !== wasOpen) {
    setWasOpen(isOpen);
    if (isOpen) {
      setIsSubmitting(false);
      setRedirectingToGoogle(false);
      setRestoreOffer(false);
      const oauthMessage = getOAuthErrorMessage(initialOAuthError);
      setErrors(oauthMessage ? { form: oauthMessage } : {});

      const existing = getRegisteredStudent();
      const draft = takeDraft();
      setIsEdit(!!existing);
      setSavedEmail(existing?.email ?? "");
      setEventId(draft?.eventId ?? existing?.eventId ?? "");
      setFirstName(draft?.firstName ?? existing?.firstName ?? "");
      setLastName(draft?.lastName ?? existing?.lastName ?? "");
      setStudentIdNumber(draft?.studentIdNumber ?? existing?.studentIdNumber ?? "");

      const initialSection = draft?.section ?? existing?.section ?? "";
      if (existing && !draft?.section) {
        // A section saved before the section list changed has to be chosen again.
        if (isKnownSection(initialSection)) setSection(initialSection.toUpperCase());
        else {
          setSection("");
          setErrors((prev) => ({ ...prev, section: "The section list has changed. Select your section again." }));
        }
      } else {
        setSection(isKnownSection(initialSection) ? initialSection.toUpperCase() : "");
      }
    }
  }

  // Load current server-verified Google OAuth session whenever the modal opens.
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setGoogleUser(undefined);
    fetch("/api/auth/google/session", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { configured?: boolean; googleUser?: GoogleSessionUser | null } | null) => {
        if (cancelled) return;
        setOAuthConfigured(data?.configured !== false);
        const user = data?.googleUser ?? null;
        setGoogleUser(user);
        if (user) {
          setFirstName((prev) => (prev.trim() ? prev : user.firstName));
          setLastName((prev) => (prev.trim() ? prev : user.lastName));
        }
      })
      .catch(() => {
        if (cancelled) return;
        setGoogleUser(null);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  // Don't come back stuck on "Saving…" when this page is shown again.
  useLayoutEffect(
    () => () => {
      setIsSubmitting(false);
      setRedirectingToGoogle(false);
      setErrors({});
    },
    []
  );

  const hasVerifiedEmail = Boolean(googleUser?.email || (isEdit && savedEmail && getRegisteredStudent()?.editToken));
  const displayEmail = googleUser?.email || (isEdit ? savedEmail : "");

  const clear = (key: keyof Errors) => {
    setErrors((prev) => (prev[key] || prev.form ? { ...prev, [key]: undefined, form: undefined } : prev));
    // The offer was made for the name, ID and email as they were; any change to them withdraws it.
    if (key !== "section" && key !== "eventId") setRestoreOffer(false);
  };

  const handleFieldBlur = (field: FieldKey, override?: Partial<Values>) => {
    const errs = validateValues(
      { firstName, lastName, studentIdNumber, section, eventId: chosenEvent, ...override },
      openEventIds,
      hasVerifiedEmail
    );
    setErrors((prev) => ({ ...prev, [field]: errs[field] }));
  };

  const googleStartHref = `/api/auth/google/start?next=${encodeURIComponent(returnTo)}`;
  const googleAuthDisabled = isSubmitting || redirectingToGoogle || !oauthConfigured;

  const handleGoogleLinkClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (googleAuthDisabled) {
      e.preventDefault();
      return;
    }
    setRedirectingToGoogle(true);
    saveDraft({
      firstName,
      lastName,
      studentIdNumber,
      section,
      eventId: chosenEvent,
    });
  };

  /** Starts a blank registration on a device that already holds someone's pass (a shared phone or computer). */
  const registerSomeoneElse = () => {
    clearStudentRegistration();
    clearDraft();
    setIsEdit(false);
    setRestoreOffer(false);
    setErrors({});
    setFirstName("");
    setLastName("");
    setStudentIdNumber("");
    setSavedEmail("");
    setSection("");
    setEventId("");
    setGoogleUser(null);
    void fetch("/api/auth/google/logout", { method: "POST", cache: "no-store" }).catch(() => {});
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void submit();
  };

  /**
   * Saves the form. The server derives the email from the verified Google OAuth
   * cookie (never from client input) and checks the save mode (`register`, `update`,
   * or `restore`).
   */
  const submit = async (confirmedRestore = false) => {
    if (isSubmitting || redirectingToGoogle) return;

    const sid = normalizeStudentId(studentIdNumber);
    const sec = section.trim().toUpperCase();

    if (sid !== studentIdNumber) setStudentIdNumber(sid);

    const errs = validateValues({ firstName, lastName, studentIdNumber: sid, section: sec, eventId: chosenEvent }, openEventIds, hasVerifiedEmail);
    setErrors(errs);
    if (Object.keys(errs).length > 0) {
      requestAnimationFrame(() => {
        const invalid = document.querySelector<HTMLElement>('[role="dialog"] [aria-invalid="true"]');
        if (invalid) invalid.focus();
        else if (errs.email) googleBtnRef.current?.focus();
      });
      return;
    }

    setIsSubmitting(true);
    const profile = {
      firstName: firstName.trim().replace(/\s+/g, " "),
      lastName: lastName.trim().replace(/\s+/g, " "),
      studentIdNumber: sid,
      // Every section names its program (MM-1A → BSBA-MM).
      majorCode: deriveMajorFromSection(sec),
      yearLevel: yearLevelForSection(sec)!,
      section: sec,
      eventId: chosenEvent,
    };

    // The database is the record of registration; the device only keeps a copy for the pass.
    const previous = getRegisteredStudent();
    // Editing means this device's own registration, same student ID. Anything else is a new registration.
    const editingOwn = isEdit && previous?.studentIdNumber === sid;
    const mode = confirmedRestore ? "restore" : editingOwn && previous?.editToken ? "update" : "register";
    let savedEmailFromServer = displayEmail;
    let editToken: string | undefined;
    setRestoreOffer(false);
    try {
      const saved = await api<{ id: string; email: string; editToken?: string }>("/api/students/register", {
        method: "POST",
        json: { ...profile, mode, ...(mode === "update" ? { editToken: previous?.editToken } : {}) },
      });
      savedEmailFromServer = saved.email;
      editToken = saved.editToken;
    } catch (err) {
      if (err instanceof ApiError) {
        // Field errors (such as a student ID that is already registered) sit beside the field.
        setErrors(Object.keys(err.fieldErrors).length ? err.fieldErrors : { form: err.message });
        // The ID is registered and the name and verified Google email match: the person may confirm it is them.
        setRestoreOffer(err.data.canRestore === true);
        requestAnimationFrame(() => {
          const invalid = document.querySelector<HTMLElement>('[role="dialog"] [aria-invalid="true"]');
          if (invalid) invalid.focus();
          else if (err.fieldErrors.email) googleBtnRef.current?.focus();
        });
      } else {
        setErrors({ form: "We couldn't reach the server to save your registration. Check your connection, then try again." });
      }
      setIsSubmitting(false);
      return;
    }

    try {
      clearDraft();
      registerStudent({ ...profile, email: savedEmailFromServer, editToken });
      onSuccess?.();
      if (goToPass) {
        router.push("/student/qr");
      } else {
        setIsSubmitting(false);
        onClose();
      }
    } catch {
      setErrors({
        form: "Your registration was saved, but we couldn't keep your pass on this device. Check that private browsing is off, then try again.",
      });
      setIsSubmitting(false);
    }
  };

  return (
    <Modal
      open={isOpen}
      onClose={() => {
        if (!isSubmitting && !redirectingToGoogle) {
          clearDraft();
          onClose();
        }
      }}
      size="lg"
      title={isEdit ? "Update your details" : "Register for your attendance pass"}
      description={
        isEdit
          ? "Correct your name, Google email, section or event. Your student ID stays the same."
          : "Sign in with your @ua.edu.ph Google account, then enter your student details as they appear on your university ID."
      }
    >
      <form onSubmit={handleSubmit} noValidate className="space-y-5">
        {errors.form && (
          <div role="alert" className="flex items-start gap-2.5 rounded-lg bg-rose-soft px-3.5 py-2.5 text-sm font-medium text-rose">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{errors.form}</span>
          </div>
        )}

        {/* University Email via Google OAuth (manual entry removed) */}
        <div>
          <p className="mb-1.5 block text-sm font-medium text-ink">
            University email{" "}
            <span className="text-brand-ink" aria-hidden="true">
              *
            </span>
          </p>

          {googleUser === undefined ? (
            <div className="flex h-11 items-center gap-2.5 rounded-lg border border-line-strong bg-paper px-3.5 text-sm text-ink-soft">
              <Loader2 className="h-4 w-4 animate-spin text-muted" aria-hidden="true" />
              <span>Checking Google sign-in…</span>
            </div>
          ) : displayEmail ? (
            <div
              className={`rounded-xl border px-3.5 py-3 ${
                errors.email ? "border-rose bg-rose-soft/30" : "border-line-strong bg-brand-tint/60"
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white ring-1 ring-line">
                    <GoogleMark />
                  </span>
                  <div className="min-w-0">
                    <p className="flex items-center gap-1.5 truncate text-sm font-semibold text-ink">
                      {displayEmail}
                      <BadgeCheck className="h-4 w-4 shrink-0 text-brand-ink" aria-label="Verified" />
                    </p>
                    <p className="text-xs text-ink-soft">
                      {googleUser ? "Verified via Google (@ua.edu.ph)" : "Verified on this device"}
                    </p>
                  </div>
                </div>
                <a
                  ref={googleBtnRef}
                  href={googleStartHref}
                  onClick={handleGoogleLinkClick}
                  aria-disabled={googleAuthDisabled || undefined}
                  tabIndex={googleAuthDisabled ? -1 : undefined}
                  className={`${btn.small} ${googleAuthDisabled ? "pointer-events-none opacity-55" : ""}`}
                >
                  {redirectingToGoogle ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
                  Switch account
                </a>
              </div>
              {isEdit && googleUser && savedEmail && googleUser.email !== savedEmail && (
                <p className="mt-2 text-xs text-brand-ink">
                  Saving will update your registered email from {savedEmail} to {googleUser.email}.
                </p>
              )}
            </div>
          ) : (
            <div
              className={`rounded-xl border p-3.5 ${
                errors.email ? "border-rose bg-rose-soft/30" : "border-line-strong bg-paper"
              }`}
            >
              <a
                ref={googleBtnRef}
                href={googleStartHref}
                onClick={handleGoogleLinkClick}
                aria-disabled={googleAuthDisabled || undefined}
                tabIndex={googleAuthDisabled ? -1 : undefined}
                className={`press inline-flex h-11 w-full items-center justify-center gap-2.5 rounded-lg border border-line-strong bg-white px-4 text-sm font-semibold text-ink shadow-xs hover:border-brand-dark hover:bg-brand-tint/40 ${
                  googleAuthDisabled ? "pointer-events-none cursor-not-allowed opacity-55" : ""
                }`}
              >
                {redirectingToGoogle ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <GoogleMark />}
                {redirectingToGoogle ? "Connecting to Google…" : "Continue with Google (@ua.edu.ph)"}
              </a>
              <p className="mt-2 text-xs text-muted">
                {oauthConfigured
                  ? "Use your official @ua.edu.ph Google account to verify your university email."
                  : "Google sign-in isn't configured on this server yet. Ask the department for help."}
              </p>
            </div>
          )}

          {errors.email && (
            <p role="alert" className="mt-1.5 text-xs font-medium text-rose">
              {errors.email}
            </p>
          )}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="First name"
            name="firstName"
            required
            autoComplete="given-name"
            maxLength={40}
            placeholder="e.g. Juan"
            disabled={isSubmitting || redirectingToGoogle}
            value={firstName}
            error={errors.firstName}
            onBlur={() => firstName.trim() && handleFieldBlur("firstName")}
            onChange={(e) => {
              setFirstName(e.target.value);
              clear("firstName");
            }}
          />
          <Field
            label="Last name"
            name="lastName"
            required
            autoComplete="family-name"
            maxLength={40}
            placeholder="e.g. Dela Cruz"
            disabled={isSubmitting || redirectingToGoogle}
            value={lastName}
            error={errors.lastName}
            onBlur={() => lastName.trim() && handleFieldBlur("lastName")}
            onChange={(e) => {
              setLastName(e.target.value);
              clear("lastName");
            }}
          />
        </div>

        <Field
          label="Student ID number"
          name="studentIdNumber"
          required
          autoComplete="off"
          inputMode="numeric"
          autoCapitalize="characters"
          placeholder="e.g. 2022001234"
          maxLength={15}
          disabled={isSubmitting || redirectingToGoogle}
          readOnly={isEdit}
          value={studentIdNumber}
          error={errors.studentIdNumber}
          hint={isEdit ? "Your student ID can’t be changed after registering." : "10-digit ID printed on your university ID."}
          onBlur={() => {
            if (!studentIdNumber.trim()) return;
            const normalized = normalizeStudentId(studentIdNumber);
            if (normalized !== studentIdNumber) setStudentIdNumber(normalized);
            handleFieldBlur("studentIdNumber", { studentIdNumber: normalized });
          }}
          onChange={(e) => {
            setStudentIdNumber(e.target.value.toUpperCase());
            clear("studentIdNumber");
          }}
        />

        {restoreOffer && (
          <div role="alert" className="rounded-lg border border-line-strong bg-brand-tint p-4 text-sm">
            <p className="font-semibold text-ink">Is this you?</p>
            <p className="mt-1 leading-relaxed text-ink-soft">
              The name and verified Google email match the registration for this student ID. If you changed phones or cleared your browser, you can put
              your pass back on this device. The device you registered with will no longer be able to edit your details.
            </p>
            <div className="mt-3 flex flex-col gap-2 sm:flex-row">
              <button type="button" onClick={() => void submit(true)} disabled={isSubmitting} className={`${btn.primary} h-11`}>
                {isSubmitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                Yes, restore my pass here
              </button>
              <button type="button" onClick={() => setRestoreOffer(false)} disabled={isSubmitting} className={`${btn.secondary} h-11`}>
                No, I’ll check my ID
              </button>
            </div>
          </div>
        )}

        {isEdit && (
          <p className="text-sm text-ink-soft">
            Not {firstName.trim() || "you"}?{" "}
            <button
              type="button"
              onClick={registerSomeoneElse}
              disabled={isSubmitting || redirectingToGoogle}
              className="press rounded font-semibold text-brand-ink underline-offset-2 hover:underline"
            >
              Register a different student
            </button>
          </p>
        )}

        <div>
          <SelectField
            label="Event"
            name="eventId"
            required
            disabled={isSubmitting || redirectingToGoogle || !eventOptions?.length}
            value={chosenEvent}
            error={errors.eventId}
            hint={
              eventsError
                ? undefined
                : !eventOptions
                  ? "Loading events…"
                  : eventOptions.length === 0
                    ? comingSoon.length > 0
                      ? `No events are open for registration yet. “${comingSoon[0].title}” opens ${formatDateTime(comingSoon[0].registration_opens_at!)}. Come back then to get your pass.`
                      : "No events are open for registration right now. Check back when the department publishes one."
                    : "Your pass is made for this event. You can change it later."
            }
            onChange={(e) => {
              const next = e.target.value;
              setEventId(next);
              handleFieldBlur("eventId", { eventId: next });
            }}
          >
            <option value="" disabled>
              {!eventOptions ? "Loading events…" : eventOptions.length === 0 ? "No open events" : "Select the event you're attending"}
            </option>
            {eventOptions?.map((ev) => (
              <option key={ev.id} value={ev.id}>
                {ev.title} · {formatDay(ev.start_time)}
              </option>
            ))}
            {comingSoon.length > 0 && !!eventOptions?.length && (
              <optgroup label="Registration opens soon">
                {comingSoon.map((ev) => (
                  <option key={ev.id} value={ev.id} disabled>
                    {ev.title} · opens {formatDateTime(ev.registration_opens_at!)}
                  </option>
                ))}
              </optgroup>
            )}
          </SelectField>
          {eventsError && (
            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-sm text-rose" role="alert">
              Couldn&apos;t load the events.
              <button
                type="button"
                onClick={reloadEvents}
                className="press inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-semibold underline-offset-2 hover:underline"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> Try again
              </button>
            </div>
          )}
        </div>

        <SelectField
          label="Section"
          name="section"
          required
          disabled={isSubmitting || redirectingToGoogle}
          value={section}
          error={errors.section}
          hint="Your year level is taken from your section."
          onChange={(e) => {
            const next = e.target.value;
            setSection(next);
            handleFieldBlur("section", { section: next });
          }}
        >
          <option value="" disabled>
            Select your section
          </option>
          {YEAR_LEVELS.map((year) => (
            <optgroup key={year} label={year}>
              {sectionsForYear(year).map((sec) => (
                <option key={sec} value={sec}>
                  {sec}
                </option>
              ))}
            </optgroup>
          ))}
        </SelectField>

        <button type="submit" disabled={isSubmitting || redirectingToGoogle} className={`${btn.primary} h-12 w-full text-[15px]`}>
          {isSubmitting ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              {goToPass ? "Opening your pass…" : "Saving…"}
            </>
          ) : (
            <>
              {isEdit ? "Save details" : "Save and show my pass"}
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </>
          )}
        </button>
      </form>
    </Modal>
  );
}

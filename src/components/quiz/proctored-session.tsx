"use client";

import { useCallback, useEffect, useState } from "react";
import { AdministratorContact } from "@/components/quiz/administrator-contact";
import { Brand } from "@/components/brand";
import { OpenRouterKeyPanel } from "@/components/openrouter-key-panel";
import { completeOpenRouterOAuth, validateBrowserOpenRouterKey, type KeySource } from "@/lib/openrouter-browser-key";
import { SEB_SETUP_SECONDS } from "@/lib/proctoring-clock";
import { ParticipantSession } from "./participant-session";
import { ResultView } from "./quiz-workspace";
import type { AssessmentResult, AttemptIntro } from "@/lib/quiz";
import { AttemptIntroPage } from "./attempt-intro";

async function requestAction(id: string, action: string, fields = {}) {
  const response = await fetch(`/api/attempts/${id}/proctoring`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, ...fields }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error ?? "Unable to complete this action.");
  return payload;
}

const FREE_ZOOM_MEETING_SECONDS = 40 * 60;

function formatAssessmentLimit(seconds: number | null) {
  if (seconds === null) return "No time limit";
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (!minutes) return `${remainder} seconds`;
  if (remainder) return `${minutes} min ${remainder} sec`;
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

export function SebLaunch({ id, authorPays, closed, score, disqualification, feedbackPending, administratorEmail, overallTimeLimitSeconds }: {
  id: string;
  authorPays: boolean;
  closed: boolean;
  score: number | null;
  disqualification: string | null;
  feedbackPending: boolean;
  administratorEmail?: string | null;
  overallTimeLimitSeconds: number | null;
}) {
  const [launch, setLaunch] = useState<{ link: string; download: string; code: string }>();
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [key, setKey] = useState("");
  const [keySource, setKeySource] = useState<KeySource>("paste");
  const [working, setWorking] = useState<"launch" | "connect" | null>(null);
  const useLongerRecording = overallTimeLimitSeconds === null ||
    overallTimeLimitSeconds + SEB_SETUP_SECONDS > FREE_ZOOM_MEETING_SECONDS;
  useEffect(() => {
    if (!launch) return;
    let active = true;
    let checking = false;
    async function checkCompletion() {
      if (checking) return;
      checking = true;
      try {
        const response = await fetch(`/api/attempts/${id}/proctoring`, { cache: "no-store" });
        if (!response.ok) return;
        const status = await response.json();
        if (active && status.finished) window.location.replace("/?tab=taken");
      } catch { /* Retry when the browser resumes or the connection returns. */ }
      finally { checking = false; }
    }
    void checkCompletion();
    const timer = window.setInterval(() => void checkCompletion(), 3000);
    const onReturn = () => { if (!document.hidden) void checkCompletion(); };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [id, launch]);
  useEffect(() => {
    if (!authorPays) return;
    void completeOpenRouterOAuth().then((connected) => {
      if (connected && "key" in connected) {
        setKey(connected.key);
        setKeySource("oauth");
      }
    }).catch((error: Error) => setError(error.message));
  }, [authorPays]);
  async function run(action: "launch" | "connect") {
    if (working) return;
    setWorking(action);
    setError("");
    setMessage("");
    try {
      if (action === "launch") {
        setLaunch(await requestAction(id, action));
      } else {
        const value = keySource === "oauth" ? (await validateBrowserOpenRouterKey()).key : key;
        await requestAction(id, action, { key: value });
        setKey("");
        setMessage(closed ? "Grading requested." : "OpenRouter connected.");
      }
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setWorking(null);
    }
  }
  return (
    <main className="app-shell seb-launch-page">
      <Brand href="/" />
      <header className="seb-launch-heading">
        <h1>{closed ? "Assessment submitted" : "Get ready for your assessment"}</h1>
        <p>{closed
          ? "Your answers have been saved. You can finish feedback or check your grading below."
          : "Complete these steps in your regular browser, then open the assessment in Safe\u00a0Exam\u00a0Browser\u00a0(SEB)."}</p>
        {!closed && <p><strong>Assessment time limit</strong> · {formatAssessmentLimit(overallTimeLimitSeconds)}. You’ll have up to {SEB_SETUP_SECONDS / 60} additional minutes for setup before the exam.</p>}
        {!closed && <a className="seb-guide-link" href="/seb-guide#test-takers" target="_blank" rel="noreferrer">
          Read the Safe Exam Browser workflow guide
          <span className="sr-only"> (opens in a new tab)</span>
        </a>}
      </header>

      {disqualification && <p className="seb-launch-notice error" role="status">Disqualified · {disqualification}</p>}
      {score !== null && <p className="seb-launch-notice" role="status">Assessment score {score}%</p>}
      {message && <p className="seb-launch-notice" role="status">{message}</p>}
      {error && <p className="seb-launch-notice error" role="alert">{error}</p>}

      {!closed && (
        <section className="seb-launch-card" aria-labelledby="seb-install-heading">
          <h2 id="seb-install-heading"><span className="seb-step-number">1.</span>Install Safe Exam Browser</h2>
          <p>Install the latest version for Windows or macOS.</p>
          <div className="seb-launch-actions">
            <a className="secondary button-link" href="https://safeexambrowser.org/download_en.html" target="_blank" rel="noreferrer">
              Download Safe Exam Browser
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
          </div>
          <p className="seb-launch-hint">Return to this page and continue with Step 2.</p>
        </section>
      )}

      {!closed && (
        <section className="seb-launch-card" aria-labelledby="seb-front-recording-heading">
          <h2 id="seb-front-recording-heading"><span className="seb-step-number">2.</span>Record your front view</h2>
          <p>Open Zoom or OBS Studio and begin recording a front-facing video. You may use the device on which you are taking your greCAPTCHA exam, or you may use another device. You need not capture your screen.</p>
          <div className="seb-launch-expectations">
            <p>Most meetings hosted on free Zoom end after 40 minutes. Your recording needs to cover setup and the assessment.</p>
            {useLongerRecording && <p><strong>Use paid Zoom or OBS Studio for this assessment.</strong></p>}
          </div>
          <div className="seb-launch-actions">
            <a className="secondary button-link" href="https://zoom.us/download" target="_blank" rel="noreferrer">
              Download Zoom
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
            <a className="secondary button-link" href="https://obsproject.com/download" target="_blank" rel="noreferrer">
              Download OBS Studio
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
          </div>
          <p>In OBS Studio, select your front webcam and start a local recording.</p>
          <p>Keep the front camera recording throughout the assessment and save the recording afterward.</p>
        </section>
      )}

      {(!closed || feedbackPending) && (
        <section className="seb-launch-card seb-launch-entry" aria-labelledby="seb-launch-heading">
          <h2 id="seb-launch-heading">
            {/* After submission this is the only step left, so it is not numbered. */}
            {closed ? "Finish your feedback in SEB" : <><span className="seb-step-number">3.</span>Open your assessment</>}
          </h2>
          <p>{closed
            ? "Prepare a launch link, then select Launch in SEB to return to the feedback screen."
            : "Save your work and close all apps besides Zoom, OBS Studio, and this browser window. Prepare a launch link below, then select Launch in SEB. If your browser asks to open Safe Exam Browser, allow it."}</p>
          {!closed && (
            <div className="seb-launch-expectations">
              <p>You will first have 10 minutes to film your test setup.</p>
              <p>Have a phone or another recording device ready for the room check and side view.</p>
              <p>Safe Exam Browser may say it can’t find Zoom or OBS Studio. If you have successfully set up Zoom or OBS Studio to record in Step 2 above, you can dismiss that message and continue.</p>
            </div>
          )}
          <div className="seb-launch-actions">
            {launch && (
              <a className="primary button-link" href={launch.link}>Launch in SEB</a>
            )}
            <button
              className={launch ? "secondary" : "primary"}
              type="button"
              disabled={working !== null}
              onClick={() => void run("launch")}
            >
              {working === "launch" ? "Preparing launch…" : launch ? "Generate new launch link" : "Prepare launch link"}
            </button>
          </div>
          <p className="seb-launch-hint">
            {launch
              ? "This link works once and expires after 10 minutes. Generate a new one if it expires."
              : "You will be signed in automatically when SEB opens."}
          </p>
          {launch && (
            <details className="seb-launch-fallback">
              <summary>SEB did not open, or it asks for a pairing code</summary>
              <div className="seb-launch-fallback-content">
                <ol>
                  <li>Download the SEB settings file using the button below.</li>
                  <li>Open the downloaded file to launch Safe Exam Browser.</li>
                  <li>If SEB asks for a pairing code, enter the code shown here.</li>
                </ol>
                <div className="seb-launch-actions">
                  <a className="secondary button-link" href={launch.download} download>Download SEB settings file</a>
                </div>
                <div className="seb-pairing-code">
                  <strong>One-time pairing code</strong>
                  <code>{launch.code}</code>
                  <p className="seb-launch-hint">Keep this code available before opening SEB. It expires with the launch link.</p>
                </div>
              </div>
            </details>
          )}
        </section>
      )}

      {authorPays && (
        <details className="seb-launch-card seb-payment-settings" open={closed || undefined}>
          <summary>{closed ? "Reconnect OpenRouter and retry grading" : "Manage your OpenRouter connection"}</summary>
          <OpenRouterKeyPanel storeForAssessment apiKey={key} source={keySource} onChange={(value, source) => {
            setKey(value);
            setKeySource(source);
          }} />
          <div className="seb-launch-actions">
            <button className="secondary" type="button" disabled={working !== null} onClick={() => void run("connect")}>
              {working === "connect" ? "Saving connection…" : closed ? "Retry grading" : "Save OpenRouter connection"}
            </button>
          </div>
        </details>
      )}
      {closed && <AdministratorContact email={administratorEmail} />}
    </main>
  );
}

type ProctorState = { started: boolean; closed: boolean; setupEndsAt: number | null; disqualification: string | null };

export function ProctoredSession({ id, intro }: { id: string; intro: AttemptIntro }) {
  const [state, setState] = useState<ProctorState>();
  const [now, setNow] = useState(0);
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  const markClosed = useCallback(() => setState(current => ({
    started: true, setupEndsAt: null, disqualification: null, ...current, closed: true,
  })), []);
  useEffect(() => {
    let active = true;
    const poll = () => {
      void requestAction(id, "check-in").then((data) => {
        if (active) {
          setState(current => current?.closed ? { ...data, closed: true } : data);
          setError("");
        }
      }).catch((error: Error) => { if (active) setError(error.message); });
    };
    poll();
    const checkIn = window.setInterval(poll, 5_000);
    const clock = window.setInterval(() => setNow(Date.now()), 250);
    return () => { active = false; clearInterval(checkIn); clearInterval(clock); };
  }, [id]);

  async function beginAssessment() {
    if (working) return;
    setWorking(true);
    setError("");
    try {
      setState(await requestAction(id, "continue"));
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setWorking(false);
    }
  }
  if (state?.closed) return <SebCompletion id={id} disqualification={state.disqualification} />;
  if (state?.started && !state.closed) return <>
    {error && <p role="alert">Connection interrupted. Reconnecting to the assessment server.</p>}
    <ParticipantSession attemptId={id} proctored onClosed={markClosed} />
  </>;
  if (!state) return <main className="app-shell seb-launch-page seb-session-page">
    <Brand />
    <p role="status">Loading assessment instructions…</p>
    {error && <p className="error" role="alert">{error}</p>}
  </main>;
  if (state.setupEndsAt === null) {
    return <AttemptIntroPage intro={intro} proctored onStart={async () => {
      setState(await requestAction(id, "setup"));
    }} />;
  }
  const remaining = Math.max(0, Math.min(SEB_SETUP_SECONDS, Math.ceil((state.setupEndsAt - now) / 1000)));
  return <main className="app-shell seb-launch-page seb-session-page">
    <Brand />
    <header className="seb-launch-heading">
      <h1>Set up your recordings</h1>
    </header>
    <section className="seb-launch-card">
      <div className="seb-setup-timer">
        <span>Setup time remaining</span>
        <strong role="timer" aria-label={`${Math.floor(remaining / 60)} minutes ${remaining % 60} seconds remaining`}>{Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, "0")}</strong>
        <span>Your assessment starts automatically when this reaches 0:00.</span>
      </div>
      <h2>Record your room and equipment</h2>
      <p>Start recording audio and video on a separate device, such as your phone. Keep it recording throughout the assessment.</p>
      <ul className="seb-recording-checklist">
        <li>Show a full 360° view of your room.</li>
        <li>Film every port on your computer and monitor.</li>
        <li>Show that you have removed earbuds and smart wearables, including smart glasses and watches.</li>
      </ul>
      <h2>Set up your side camera</h2>
      <p>Position your phone so the side view includes your head, torso, hands, computer, and monitor. The screen contents don’t need to be visible. Keep both hands inside the frame at all times and leave the phone recording until the assessment ends.</p>
      <div className="seb-launch-expectations">
        <p>Select “Begin assessment now” when the room check is complete and both cameras are recording. Do not talk during the assessment.</p>
      </div>
      <div className="seb-launch-actions">
        <button className="primary" type="button" disabled={working || remaining === 0} onClick={() => void beginAssessment()}>
          {working ? "Please wait…" : remaining === 0 ? "Starting assessment…" : "Begin assessment now"}
        </button>
      </div>
      {error && <p className="seb-launch-notice error" role="alert">{error}</p>}
    </section>
  </main>;
}

function SebCompletion({ id, disqualification }: { id: string; disqualification: string | null }) {
  const [result, setResult] = useState<AssessmentResult>();
  const [status, setStatus] = useState("Checking grading progress…");
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const response = await fetch(`/api/attempts/${id}/grading`, { cache: "no-store" });
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error ?? "Unable to check grading. Retrying…");
        if (!active) return;
        setError("");
        if (payload.status === "completed" && payload.result) { setResult(payload.result); return; }
        setStatus(payload.status === "failed" || payload.status === "not_started"
          ? payload.gradingCredentialRequired
            ? "Grading needs attention. Please remain in SEB and contact the organizer for help with the OpenRouter connection."
            : "Grading is not available yet. Please remain in SEB and contact the organizer if it does not resume."
          : payload.status === "running" ? "Your assessment is being graded…" : "Your assessment is queued for grading…");
      } catch (caught) { if (active) setError((caught as Error).message); }
      if (active) timer = setTimeout(() => void poll(), 2000);
    }
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [id]);

  async function quit() {
    const data = await requestAction(id, "quit");
    window.location.assign(data.quitUrl);
  }

  if (result) return <>
    {disqualification && <p className="seb-review-notice" role="status">Flagged for organizer review: {disqualification}. Your saved answers were graded.</p>}
    <ResultView result={result} collectFeedback onFinish={quit} />
  </>;
  return <main className="app-shell seb-launch-page seb-session-page">
    <Brand />
    <header className="seb-launch-heading"><p className="eyebrow">Answers saved</p><h1>Assessment submitted</h1>
      <p>Please wait while your assessment is graded. Keep Safe Exam Browser open.</p></header>
    {disqualification && <p className="seb-launch-notice error" role="status">Flagged for organizer review: {disqualification}</p>}
    <section className="seb-launch-card">
      <h2 role="status">{status}</h2>
      <p>When grading finishes, review your results and submit your feedback here in SEB. You can exit after submitting feedback.</p>
      {error && <p className="seb-launch-notice error" role="alert">{error}</p>}

    </section>
  </main>;
}

import type { Metadata } from "next";
import Image from "next/image";
import { Brand } from "@/components/brand";
import styles from "./guide.module.css";

export const metadata: Metadata = {
  title: "Safe Exam Browser workflow | greCAPTCHA",
  description: "How to create, share, take, and finish a greCAPTCHA assessment in Safe Exam Browser.",
};

function Screenshot({ file, alt, caption, height }: { file: string; alt: string; caption: string; height: number }) {
  const src = `/figures/seb-guide/${file}.png`;
  return (
    <figure className={styles.figure}>
      <a href={src} target="_blank" rel="noreferrer" aria-label={`Open full-size screenshot: ${alt}`}>
        <Image src={src} alt={alt} width={1080} height={height} sizes="(max-width: 850px) 94vw, 820px" unoptimized />
      </a>
      <figcaption>{caption}</figcaption>
    </figure>
  );
}

export default function SebGuide() {
  return (
    <main className={`app-shell ${styles.page}`}>
      <Brand href="/" />
      <header className={styles.hero}>
        <h1>Safe Exam Browser workflow</h1>
        <p>Create and share an assessment, or get ready to take one in Safe Exam Browser (SEB).</p>
        <nav aria-label="Guide sections">
          <a href="#test-creators">For test creators</a>
          <a href="#test-takers">For test takers</a>
        </nav>
      </header>

      <section id="test-creators" className={styles.section} aria-labelledby="creators-heading">
        <h2 id="creators-heading">For test creators</h2>
        <ol className={styles.steps}>
          <li>
            <h3>Set up your assessment</h3>
            <p>Sign in to your verified account and complete the required account security setup. In the test creation form, choose who supplies the manuscript or codebase and who pays for generation and grading. If you pay, connect OpenRouter in the creator dashboard. Provide the source material if you are the uploader, then choose your model and question settings.</p>
          </li>
          <li>
            <h3>Set a time limit and require SEB</h3>
            <p>Enter an <strong>Overall time limit</strong>. Under <strong>Proctoring</strong>, check <strong>Require Safe Exam Browser</strong>. The participant gets a separate 10-minute recording setup window before the timed exam.</p>
            <Screenshot file="creator" alt="Creator form showing the overall time limit and the selected Require Safe Exam Browser checkbox" caption="Set the overall exam time, then enable Safe Exam Browser under Proctoring." height={242} />
          </li>
          <li>
            <h3>Generate questions or create an invitation</h3>
            <p>Select <strong>Generate question set</strong>.</p>
          </li>
          <li>
            <h3>Share the assessment and Zoom links</h3>
            <p>Open <strong>Tests You’ve Created</strong> and copy the test or invitation link. Schedule a meeting from your paid Zoom account with cloud recording enabled. Send the participant both links and this guide. Ask them to join the same meeting on their exam laptop and phone using the Zoom app.</p>
          </li>
          <li>
            <h3>Review submissions</h3>
            <p>Return to <strong>Tests You’ve Created</strong>, expand the test, and open an attempt or its grading report.</p>
          </li>
        </ol>
      </section>

      <section id="test-takers" className={styles.section} aria-labelledby="takers-heading">
        <h2 id="takers-heading">For test takers</h2>
        <ol className={styles.steps}>
          <li>
            <h3>Open the link in your regular browser</h3>
            <p>Sign in or create an account and verify your email. If the invitation asks you for source material or an OpenRouter connection, provide it and select <strong>Generate my assessment</strong>. Wait for the questions to generate.</p>
          </li>
          <li>
            <h3>Install SEB and join your administrator’s Zoom meeting</h3>
            <p>On <strong>Get ready for your assessment</strong>, install the latest version of <a href="https://safeexambrowser.org/download_en.html">Safe Exam Browser</a> for Windows or macOS. Your test administrator will send you a Zoom meeting link. The meeting is set to record to the cloud.</p>
            <p>Open the same link in the <a href="https://zoom.us/download">Zoom app</a> on your exam laptop and phone. Mute audio on one device and leave it enabled on the other. Either device can provide the audio.</p>
            <p>Turn on both cameras. Use the laptop webcam for your front view and keep your phone ready for the room check and side view. You need not share your screen. Before launching SEB, confirm that both camera feeds are visible and the cloud recording has started.</p>
            <Screenshot file="launch" alt="Get ready for your assessment page showing how to install SEB, join Zoom on both devices, and launch SEB" caption="Join Zoom from both devices before you open Safe Exam Browser." height={1465} />
          </li>
          <li>
            <h3>Launch in SEB</h3>
            <p>Keep Zoom open on both devices. On your laptop, save your work and close other apps besides Zoom and your browser. Select <strong>Prepare launch link</strong>, then <strong>Launch in SEB</strong>. If your browser asks to open Safe Exam Browser, allow it.</p>
            <p>If automatic launch fails, expand <strong>SEB did not open, or it asks for a pairing code</strong>. Download and open the settings file, then enter the one-time pairing code when prompted. The launch link and code expire after 10 minutes. If SEB verification fails, share the diagnostic code on the screen with the organizer.</p>
          </li>
          <li>
            <h3>Record the room and set up your side camera</h3>
            <p>Select <strong>Begin assessment setup</strong> to start the 10-minute countdown. Use your phone’s camera in the Zoom meeting to show a full 360° view of the room, every port on your computer and monitor, and that you’ve removed earbuds and smart wearables, including smart glasses and watches. Then position the phone so it shows your head, torso, both hands, computer, and monitor from the side. Keep both hands in frame and both Zoom cameras on throughout the exam.</p>
            <Screenshot file="setup" alt="The running setup countdown above the room and equipment checklist and side-camera instructions" caption="The setup screen keeps the checklist visible while the countdown runs." height={1016} />
          </li>
          <li>
            <h3>Start, answer, and submit</h3>
            <p>When both cameras are on in the recorded Zoom meeting and your setup is complete, select <strong>Begin assessment now</strong>. Otherwise the exam starts when setup reaches 0:00. Your answers save as you work. Submit when finished. If exam time expires, the app submits the saved answers automatically.</p>
          </li>
          <li>
            <h3>Finish grading and feedback</h3>
            <p>Keep SEB open while your assessment is graded. Review your results and submit feedback before exiting SEB. Once SEB has closed, you must exit the Zoom meeting on both devices.</p>
            <p>You are finished with the assessment. The test administrator will view your report on greCAPTCHA.com, and can see the recorded Zoom meeting in the cloud.</p>
            <Screenshot file="submitted" alt="Assessment submitted screen showing that grading is in progress and asking the participant to keep SEB open" caption="The submission screen tells you when to wait for grading and complete feedback." height={475} />
          </li>
        </ol>
      </section>
    </main>
  );
}

import { Composition } from "remotion";
import {
  Bullets,
  Code,
  LowerThird,
  Quote,
  Section,
  Title,
  type SceneProps,
} from "./templates";
import { CaseFile, CrimeTitle, StatCounter, Timeline } from "./crime-a";
import { EvidenceBoard, MapPin, RedactedDocument, TypewriterLetter } from "./crime-b";

const DEFAULT_PROPS: SceneProps = {
  durationSeconds: 3,
  fps: 30,
  width: 1920,
  height: 1080,
};

const TEMPLATES = {
  title: Title,
  section: Section,
  bullets: Bullets,
  quote: Quote,
  code: Code,
  "lower-third": LowerThird,
  // Story templates (true_crime_demo_20261128): full-frame, own backgrounds.
  "crime-title": CrimeTitle,
  "stat-counter": StatCounter,
  "case-file": CaseFile,
  timeline: Timeline,
  "evidence-board": EvidenceBoard,
  "redacted-document": RedactedDocument,
  "map-pin": MapPin,
  "typewriter-letter": TypewriterLetter,
} as const;

export const RemotionRoot: React.FC = () => {
  return (
    <>
      {Object.entries(TEMPLATES).map(([id, Component]) => (
        <Composition
          key={id}
          id={id}
          component={Component}
          durationInFrames={90}
          fps={30}
          width={1920}
          height={1080}
          defaultProps={DEFAULT_PROPS}
        />
      ))}
    </>
  );
};

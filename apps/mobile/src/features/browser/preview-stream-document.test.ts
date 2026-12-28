import { expect, it } from "vite-plus/test";

import {
  previewStreamConfigurationKey,
  type PreviewStreamConfiguration,
} from "./preview-stream-document";

const configuration = {
  access: {} as PreviewStreamConfiguration["access"],
  threadId: "thread",
  tabId: "tab",
  interactive: true,
  background: "#000",
  labels: {
    page: "Browser page",
    pageInput: "Browser page input",
    pictureInPictureNotReady: "Not ready",
    pictureInPictureUnavailable: "Unavailable",
  },
} satisfies PreviewStreamConfiguration;

it("keeps the stream identity stable when only PDF pause state changes", () => {
  expect(previewStreamConfigurationKey(configuration)).toBe(
    previewStreamConfigurationKey({ ...configuration, paused: true, pausedForPdf: true }),
  );
});

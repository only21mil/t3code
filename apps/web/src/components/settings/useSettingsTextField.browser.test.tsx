import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { useSettingsTextField } from "./useSettingsTextField";

function SettingsTextFields() {
  const [values, setValues] = useState({ title: "", prefix: "main/" });
  const [failed, setFailed] = useState(false);
  const title = useSettingsTextField(values.title, false, "settings", (value, onFailed) =>
    failed ? onFailed() : setValues((current) => ({ ...current, title: value })),
  );
  const prefix = useSettingsTextField(values.prefix, false, "settings", (value, onFailed) =>
    failed ? onFailed() : setValues((current) => ({ ...current, prefix: value })),
  );
  return (
    <>
      <textarea aria-label="Thread title instructions" defaultValue={values.title} {...title} />
      <input aria-label="Branch prefix" defaultValue={values.prefix} {...prefix} />
      <button onClick={() => setValues((current) => ({ ...current, title: "outside" }))}>
        Outside update
      </button>
      <button onClick={() => setFailed(true)}>Fail saves</button>
    </>
  );
}

it("keeps two settings drafts across window blur, failure, and outside changes", async () => {
  await using screen = await render(<SettingsTextFields />);
  const title = screen.getByLabelText("Thread title instructions");
  const prefix = screen.getByLabelText("Branch prefix");

  title.element().focus();
  await userEvent.type(title, "Lead with the ticket number, then");
  window.dispatchEvent(new Event("blur"));
  title.element().blur();
  title.element().focus();
  await userEvent.keyboard("{End}");
  await userEvent.type(title, " the feature");
  expect((title.element() as HTMLTextAreaElement).value).toBe(
    "Lead with the ticket number, then the feature",
  );

  await userEvent.click(screen.getByRole("button", { name: "Fail saves" }));
  await userEvent.click(prefix);
  await userEvent.type(prefix, "feature/");
  prefix.element().blur();
  expect((prefix.element() as HTMLInputElement).value).toBe("main/feature/");

  await userEvent.click(screen.getByRole("button", { name: "Outside update" }));
  expect((title.element() as HTMLTextAreaElement).value).toBe("outside");
});

import { describe, expect, it } from "vite-plus/test";
import { type RtfFormFieldFormat, rtfFormFieldChoices } from "./rtfFormField.ts";

const FIELD = String.raw`{\field{\*\fldinst { FORMDROPDOWN {\*\formfield{\fftype2CHOICE{\*\ffl Red}{\*\ffl Green}}}}}{\fldrslt RESULT}}`;

// Style 1 is hidden, style 2 sets no visibility, and style 3 is deleted.
const STYLES = new Map([
  [1, { hiddenText: true }],
  [2, {}],
  [3, { deleted: true }],
]);

function shown(
  choice: string,
  result = "",
  fieldFormat?: RtfFormFieldFormat,
  instructionFormat?: RtfFormFieldFormat,
) {
  const source = FIELD.replace("CHOICE", choice).replace("RESULT", result);
  const entry = rtfFormFieldChoices(source, STYLES)(
    source.indexOf("\\fldinst ") + 9,
    fieldFormat,
    instructionFormat,
  );
  return typeof entry === "number" ? source.slice(entry, source.indexOf("}", entry)) : entry;
}

describe("RTF drop-down form fields", () => {
  it("finds the chosen entry, or the default one until an entry is picked", () => {
    expect(shown(String.raw`\ffres1`)).toBe("Green");
    expect(shown(String.raw`\ffres0\ffdefres1`)).toBe("Red");
    expect(shown(String.raw`\ffres25\ffdefres1`)).toBe("Green");
    expect(shown(String.raw`\ffdefres1`)).toBe("Green");
    expect(shown("")).toBe("Red");
    expect(shown(String.raw`\ffres2`)).toBeUndefined();
  });

  it("leaves a field alone when it caches result text", () => {
    expect(shown(String.raw`\ffres1`, String.raw`{\b  }{\*\bkmkstart colour}`)).toBe("Green");
    for (const unseen of [
      String.raw`{\v Hidden}`,
      String.raw`{\deleted Deleted}`,
      String.raw`\cs1 {\cs2 Hidden}`,
      String.raw`{\shp{\*\shpinst{\shptxt \v Hidden}}}`,
      String.raw`{\*\do\dptxbx{\dptxbxtext{\pict\pngblip 123456}}}`,
      String.raw`{\*\do\dptxbx{\dptxbxtext \v Hidden}}`,
      String.raw`{\*\do\dptxbx{\dptxbxtext \deleted Deleted}}`,
      String.raw`{\*\do\dptxbx{\dptxbxtext\cs1 {\cs2 Hidden}}}`,
      String.raw`{\shprslt{\*\do\dptxbx{\dptxbxtext Hidden}}}`,
      String.raw`{\upr{ANSI}{\*\ud \v Hidden}}`,
      String.raw`{\upr{ANSI}{\*\ud }}`,
    ])
      expect(shown(String.raw`\ffres1`, unseen)).toBe("Green");
    for (const result of [
      "Green",
      String.raw`{\b \'fc}`,
      String.raw`\u252?`,
      String.raw`\~`,
      String.raw`\emdash`,
      String.raw`{\*\cs7 Green}`,
      String.raw`{\v Hidden}\v\v0 Green`,
      String.raw`\cs1 {\plain\cs2 Green}`,
      String.raw`{\deleted Red}{\upr{}{\*\ud \u9733?}}`,
      String.raw`{\shp{\*\shpinst{\shptxt Green}}}`,
      String.raw`{\*\do\dptxbx{\dptxbxtext Green}}`,
      String.raw`{\*\do\dptxbx{\dptxbxtext{\v Hidden}\v\v0 Green}}`,
      String.raw`{\*\do\dptxbx{\dptxbxtext\cs1 {\plain\cs2 Green}}}`,
    ])
      expect(shown(String.raw`\ffres1`, result)).toBeUndefined();
    expect(
      shown(String.raw`\ffres1`, String.raw`{\cs1 Red}`, { hiddenText: false }),
    ).toBeUndefined();
    expect(shown(String.raw`\ffres1`, String.raw`{\plain\cs1 Red}`, { hiddenText: false })).toBe(
      "Green",
    );
    expect(shown(String.raw`\ffres1`, String.raw`{\cs3 Red}`, { deleted: false })).toBeUndefined();
    expect(
      shown(String.raw`\ffres1`, String.raw`{\deleted Red}`, {}, { deleted: true }),
    ).toBeUndefined();
    for (const hiddenField of [
      String.raw`{\field{\*\fldinst {\deleted FORMCHECKBOX }{\deleted {\*\formfield{\fftype1\ffres1}}}}{\fldrslt {\deleted x}}}`,
      String.raw`{\field{\*\fldinst {\v FORMCHECKBOX }{\v {\*\formfield{\fftype1\ffres1}}}}{\fldrslt {\v x}}}`,
      String.raw`{\field{\*\fldinst {\deleted FORMDROPDOWN }{\*\formfield{\fftype2\ffres1{\*\ffl Red}{\*\ffl Green}}}}{\fldrslt {\deleted Red}}}`,
      String.raw`{\field{\*\fldinst {\v FORMDROPDOWN }{\*\formfield{\fftype2\ffres1{\*\ffl Red}{\*\ffl Green}}}}{\fldrslt {\v Red}}}`,
      `{\\field{\\*\\fldinst {\\deleted FORM\r\nDROPDOWN }{\\*\\formfield{\\fftype2\\ffres1{\\*\\ffl Red}{\\*\\ffl Green}}}}{\\fldrslt {\\deleted Red}}}`,
      `{\\field{\\*\\fldinst {\\v FORM\r\nCHECKBOX }{\\*\\formfield{\\fftype1\\ffres1}}}{\\fldrslt {\\v x}}}`,
      String.raw`{\field{\*\fldinst FORMCHECKBOX {\deleted {\*\formfield{\fftype1\ffres1}}}}{\fldrslt {\deleted x}}}`,
    ])
      expect(
        rtfFormFieldChoices(hiddenField, STYLES)(hiddenField.indexOf("\\fldinst ") + 9),
      ).toBeUndefined();
    const wrappedVisible = `{\\field{\\*\\fldinst FORM\r\nDROPDOWN {\\*\\formfield{\\fftype2\\ffres1{\\*\\ffl Red}{\\*\\ffl Green}}}}{\\fldrslt }}`;
    const wrappedEntry = rtfFormFieldChoices(
      wrappedVisible,
      STYLES,
    )(wrappedVisible.indexOf("\\fldinst ") + 9);
    expect(typeof wrappedEntry).toBe("number");
    if (typeof wrappedEntry === "number")
      expect(wrappedVisible.slice(wrappedEntry, wrappedVisible.indexOf("}", wrappedEntry))).toBe(
        "Green",
      );
  });

  it("stops at binary data whose length does not fit the document", () => {
    for (const length of ["-6", "-1", "99", "99999999999999999999"]) {
      expect(shown(String.raw`\ffres1`, String.raw`\bin${length} `)).toBeUndefined();
      expect(shown(String.raw`\ffres1\bin${length} `)).toBeUndefined();
    }
    expect(shown(String.raw`\ffres1`, String.raw`\bin3 {{{`)).toBe("Green");
  });
});

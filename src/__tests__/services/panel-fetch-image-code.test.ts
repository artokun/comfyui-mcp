// comfyui-mcp-panel#2217 — reading the panel image relay's typed failure field.
import { describe, expect, it } from "vitest";
import {
  attachPanelFetchImageCode,
  panelFetchImageCodeOf,
  readPanelFetchImageCode,
} from "../../services/panel-fetch-image-code.js";

describe("readPanelFetchImageCode", () => {
  it("reads too_large with its size and cap", () => {
    expect(
      readPanelFetchImageCode({
        rid: "r",
        ok: false,
        error: "fetch_image response exceeds the 33554432-byte limit",
        fetch_image_code: "too_large",
        fetch_image_bytes: 40_000_000,
        fetch_image_max_bytes: 33_554_432,
      }),
    ).toEqual({ code: "too_large", bytes: 40_000_000, maxBytes: 33_554_432 });
  });

  it("reads other known codes without size fields", () => {
    expect(readPanelFetchImageCode({ ok: false, fetch_image_code: "timeout", fetch_image_bytes: 3 })).toEqual({
      code: "timeout",
    });
  });

  it("answers null for an unknown code, a missing field, an inherited one or junk sizes", () => {
    expect(readPanelFetchImageCode({ ok: false, fetch_image_code: "melted" })).toBeNull();
    expect(readPanelFetchImageCode({ ok: false, error: "fetch_image response exceeds" })).toBeNull();
    expect(readPanelFetchImageCode(Object.create({ fetch_image_code: "too_large" }))).toBeNull();
    expect(readPanelFetchImageCode(null)).toBeNull();
    expect(
      readPanelFetchImageCode({ fetch_image_code: "too_large", fetch_image_bytes: -1, fetch_image_max_bytes: "32MB" }),
    ).toEqual({ code: "too_large" });
  });

  it("travels on the error only through attach, never as a settable property", () => {
    const err = new Error("x");
    expect(panelFetchImageCodeOf(err)).toBeNull();
    Object.assign(err, { code: "too_large", fetchImageCode: { code: "too_large" } });
    expect(panelFetchImageCodeOf(err)).toBeNull();
    attachPanelFetchImageCode(err, { code: "too_large", bytes: 5 });
    expect(panelFetchImageCodeOf(err)).toEqual({ code: "too_large", bytes: 5 });
  });
});

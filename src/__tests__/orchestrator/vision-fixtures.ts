// Small solid-color raster fixtures, so tests exercise the same decode path as real uploads.
export const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWNgYPgPQzAWADXeBftgadRfAAAAAElFTkSuQmCC";
export const JPEG_B64 = "/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAACAAMDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQj/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCewFIh3//Z";
export const WEBP_B64 = "UklGRjoAAABXRUJQVlA4IC4AAACQAQCdASoDAAIAAUAmJaACdLoAA5gA/vtV4/+lwf/S4P/pcH/pcH8bss4bpAAA";
export const GIF_B64 = "R0lGODlhAwACAIAAAExpcQAA/yH5BAUAAAAALAAAAAADAAIAAAICjF8AOw==";

export function pngFixture(length?: number): Uint8Array {
  const png = Buffer.from(PNG_B64, "base64");
  const body = new Uint8Array(length ?? png.length);
  body.set(png);
  return body;
}

import { createApp, h, nextTick, reactive } from "vue";
import { expect, it } from "vitest";
import PlaybackArtwork from "./PlaybackArtwork.vue";

it("keeps decoded artwork visible while skipping an unfinished cover", async () => {
  const props = reactive<{ src?: string; pending: boolean }>({ src: "/first.jpg", pending: false });
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp({ render: () => h(PlaybackArtwork, props) });
  app.mount(root);

  const visibleSrc = () => root.querySelector("img:not(.invisible)")?.getAttribute("src");
  const load = (src: string, decode: Promise<void> = Promise.resolve()) => {
    const image = root.querySelector<HTMLImageElement>(`img[src="${src}"]`)!;
    Object.defineProperty(image, "decode", { value: () => decode });
    image.dispatchEvent(new Event("load"));
  };

  try {
    load("/first.jpg");
    await Promise.resolve();
    await nextTick();
    expect(visibleSrc()).toBe("/first.jpg");

    props.src = "/skipped.jpg";
    await nextTick();
    let finishSkipped!: () => void;
    load(
      "/skipped.jpg",
      new Promise<void>((resolve) => {
        finishSkipped = resolve;
      }),
    );

    props.src = undefined;
    props.pending = true;
    await nextTick();
    expect(visibleSrc()).toBe("/first.jpg");

    props.src = "/latest.jpg";
    props.pending = false;
    await nextTick();
    finishSkipped();
    load("/latest.jpg");
    await Promise.resolve();
    await nextTick();
    expect(visibleSrc()).toBe("/latest.jpg");
    expect(root.querySelectorAll("img")).toHaveLength(1);
  } finally {
    app.unmount();
    root.remove();
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { needsOriginalImage } from "./image-thumbnail";

const node = { naturalWidth: 4096, naturalHeight: 2160, renderedWidth: 384, renderedHeight: 200, scale: 1, devicePixelRatio: 2 };

test("use the preview at its physical-pixel boundary, upgrade only beyond it", () => {
    assert.equal(needsOriginalImage(node), false);
    assert.equal(needsOriginalImage({ ...node, scale: 1.1 }), true);
    assert.equal(needsOriginalImage({ ...node, scale: 1.1, devicePixelRatio: 1 }), false);
});

test("keep originals for measurement and images smaller than a thumbnail", () => {
    assert.ok(needsOriginalImage({ ...node, naturalWidth: undefined }));
    assert.ok(needsOriginalImage({ ...node, naturalWidth: 250, naturalHeight: 320, scale: 0.1 }));
});

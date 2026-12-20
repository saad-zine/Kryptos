import { useState } from "react";
import { MarkFileText, MarkImage, MarkX } from "@/components/marks";
import { formatSize } from "@/lib/files";
import { isImageFile } from "@/lib/ocr";
import type { Attachment } from "@/lib/store";

function PreviewModal({ attachment, onClose }: { attachment: Attachment; onClose: () => void }) {
  const isImage = isImageFile({ name: attachment.name, type: "" } as File);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`Preview ${attachment.name}`}
    >
      <div className="relative w-full max-w-3xl max-h-[90vh] bg-bg rounded-xl shadow-2xl overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-4 py-3 border-b border-line/40">
          <span className="text-sm font-medium text-fg truncate">{attachment.name}</span>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-muted hover:bg-raised hover:text-fg transition-colors"
            aria-label="Close preview"
          >
            <MarkX className="size-5" />
          </button>
        </div>
        <div className="p-4 max-h-[calc(90vh-140px)] overflow-auto">
          {isImage && attachment.previewUrl && (
            <img
              src={attachment.previewUrl}
              alt={`Preview of ${attachment.name}`}
              className="max-w-full max-h-[70vh] object-contain"
            />
          )}
          {!isImage && (
            <div className="flex flex-col items-center justify-center py-12 text-center text-muted">
              <MarkFileText className="size-12 mb-3" />
              <p className="text-sm">Preview not available for this file type.</p>
              <p className="text-xs text-faint mt-1">Text content ({attachment.text.length} chars) is attached to your message.</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function AttachmentList({
  attachments,
  onRemove,
}: {
  attachments: Attachment[];
  onRemove: (id: string) => void;
}) {
  const [previewAttachment, setPreviewAttachment] = useState<Attachment | null>(null);

  if (attachments.length === 0) return null;

  return (
    <>
      <div className="mb-2 flex flex-wrap gap-1.5">
        {attachments.map((file) => {
          const isImage = isImageFile({ name: file.name, type: "" } as File);
          return (
            <span
              key={file.id}
              className="flex max-w-full items-center gap-1.5 rounded-md border border-line bg-surface px-2 py-1 text-[11px] cursor-pointer hover:bg-surface/80 transition-colors"
              onClick={() => setPreviewAttachment(file)}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setPreviewAttachment(file);
                }
              }}
              aria-label={`Preview ${file.name}`}
            >
              {isImage ? <MarkImage className="size-3.5 shrink-0 text-lime" /> : <MarkFileText className="size-3.5 shrink-0 text-muted" />}
              <span className="max-w-44 truncate text-fg">{file.name}</span>
              <span className="shrink-0 text-faint">{formatSize(file.size)}</span>
              <button
                type="button"
                aria-label={`Remove ${file.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onRemove(file.id);
                }}
                className="rounded p-0.5 text-faint hover:bg-raised hover:text-fg"
              >
                <MarkX className="size-3" />
              </button>
            </span>
          );
        })}
      </div>
      {previewAttachment && (
        <PreviewModal attachment={previewAttachment} onClose={() => setPreviewAttachment(null)} />
      )}
    </>
  );
}
import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2, FileText, Download, RefreshCw, ExternalLink } from 'lucide-react';
import client from '../../api/client';

/**
 * Dec 4, 2026: an MKTG attachment shown right on the page, as the order trail shows payment proofs.
 * Images show as a picture, PDFs in a viewer; anything else gets an Open link.
 * The view link is signed and lasts 5 minutes (paymentProofStorage VIEW_URL_TTL_SECONDS), so it is
 * fetched fresh after 4 minutes, and "Refresh link" gets a new one if a tab sat open too long.
 *
 *   <FilePreview maId={1} file={{ id, file_name, content_type }} />
 */
export const kindOf = (f) => {
  const t = String(f.content_type || '').toLowerCase();
  const n = String(f.file_name || '').toLowerCase();
  if (t.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp)$/.test(n)) return 'image';
  if (t === 'application/pdf' || n.endsWith('.pdf')) return 'pdf';
  return 'other';
};

const FilePreview = ({ maId, file }) => {
  const kind = kindOf(file);
  const { data: url, isLoading, isError, refetch, isFetching } = useQuery({
    queryKey: ['ma-file-url', maId, file.id],
    queryFn: async () => (await client.get(`/api/marketing/${maId}/files/${file.id}/url`)).data.data.url,
    staleTime: 4 * 60 * 1000,
    refetchInterval: 4 * 60 * 1000,
    retry: 1
  });
  const download = async () => {
    const { data } = await client.get(`/api/marketing/${maId}/files/${file.id}/url`, { params: { download: 1 } });
    window.location.href = data.data.url;
  };

  return (
    <div className="mt-2 overflow-hidden rounded-lg border border-slate-200 bg-slate-50">
      <div className="flex flex-wrap items-center justify-end gap-3 border-b border-slate-200 bg-white px-3 py-1.5 text-xs text-ink-secondary">
        {url && <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 hover:text-ink-primary"><ExternalLink size={13} /> Open</a>}
        <button type="button" onClick={download} className="inline-flex items-center gap-1 hover:text-ink-primary"><Download size={13} /> Download</button>
        <button type="button" onClick={() => refetch()} className="inline-flex items-center gap-1 hover:text-ink-primary">
          <RefreshCw size={13} className={isFetching ? 'animate-spin' : ''} /> Refresh link
        </button>
      </div>
      {isLoading ? (
        <div className="flex h-40 items-center justify-center text-ink-secondary"><Loader2 className="h-5 w-5 animate-spin" /></div>
      ) : isError || !url ? (
        <p className="p-4 text-center text-sm text-amber-800">This file can't be shown right now. Try “Refresh link”.</p>
      ) : kind === 'image' ? (
        <a href={url} target="_blank" rel="noopener noreferrer" className="block bg-white">
          <img src={url} alt={file.file_name} className="mx-auto max-h-[28rem] w-auto" onError={() => refetch()} />
        </a>
      ) : kind === 'pdf' ? (
        <iframe src={url} title={file.file_name} className="block h-[32rem] w-full bg-white" />
      ) : (
        <div className="p-6 text-center">
          <FileText className="mx-auto mb-2 h-10 w-10 text-ink-secondary/50" />
          <a href={url} target="_blank" rel="noopener noreferrer" className="text-sm font-semibold text-getmeds-blue underline">Open {file.file_name}</a>
          <p className="mt-1 text-[11px] text-ink-secondary">This kind of file can't be previewed here.</p>
        </div>
      )}
    </div>
  );
};

export default FilePreview;

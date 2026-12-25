import React, { useState, useEffect } from 'react';
import { getSecureURL, revokeSecureURL } from '../../services/storageService';
import { Loader2, XCircle, FileText, ImageIcon, RotateCcw } from 'lucide-react';

interface SecureDocumentLinkProps {
  path?: string | any;
  fileUrl?: string | any;
  className?: string;
  fallbackText?: string;
  children?: React.ReactNode;
}

const SAFE_DATA_URL_RE = /^data:(application\/pdf|image\/(png|jpeg|jpg|webp));base64,/i;

const isSafeUrl = (urlStr: string): boolean => {
  const trimmed = urlStr.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('javascript:') || lower.startsWith('vbscript:')) {
    return false;
  }
  if (lower.startsWith('data:')) {
    // Phase 7 (#3): Block arbitrary data: URIs (e.g. text/html, image/svg+xml) to prevent same-origin XSS
    return SAFE_DATA_URL_RE.test(trimmed);
  }
  return lower.startsWith('http://') || lower.startsWith('https://') || lower.startsWith('blob:');
};

const SecureDocumentLink: React.FC<SecureDocumentLinkProps> = ({ 
  path: rawPath, 
  fileUrl,
  className = "inline-flex items-center px-3 py-2 bg-blue-50 text-blue-700 rounded-lg hover:bg-blue-100 transition-all border border-blue-100 font-bold text-xs uppercase shadow-sm group",
  fallbackText = "Document unavailable",
  children
}) => {
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Sanitize: extract storagePath or path from object or string
  const target = rawPath ?? fileUrl;
  const path = typeof target === 'object' && target !== null
    ? ((target as any).storagePath || (target as any).path || (target as any).url || (target as any).downloadUrl || (target as any).fileUrl || '')
    : (typeof target === 'string' ? target : '');

  const openDocument = async () => {
    if (!path || loading) return;

    setLoading(true);
    setErrorMsg(null);
    try {
      let resolvedUrl = await getSecureURL(path);
      if (resolvedUrl && resolvedUrl.toLowerCase().trim().startsWith('data:')) {
        if (!SAFE_DATA_URL_RE.test(resolvedUrl.trim())) {
          setErrorMsg("Unsupported or unsafe document format.");
          return;
        }
        const res = await fetch(resolvedUrl);
        const blob = await res.blob();
        resolvedUrl = URL.createObjectURL(blob);
      }
      if (resolvedUrl && isSafeUrl(resolvedUrl)) {
        window.open(resolvedUrl, '_blank', 'noopener,noreferrer');
        // Revoke temporary blob URL after 60s so new tab has rendered it without permanently leaking memory
        if (resolvedUrl.startsWith('blob:')) {
          setTimeout(() => {
            revokeSecureURL(resolvedUrl);
          }, 60000);
        }
      } else {
        setErrorMsg("Unable to open document. Please retry.");
      }
    } catch (err) {
      console.error("Failed to view secure document:", err);
      setErrorMsg("Failed to load document.");
    } finally {
      setLoading(false);
    }
  };

  const handleClick = async (e: React.MouseEvent<HTMLAnchorElement | HTMLButtonElement>) => {
    e.preventDefault();
    await openDocument();
  };

  if (loading) {
    return (
      <span className="text-xs text-gray-500 italic inline-flex items-center gap-1.5">
        <Loader2 size={12} className="animate-spin text-blue-600" /> Fetching document...
      </span>
    );
  }
  
  if (!path) {
    return (
      <span className="text-xs text-red-500 italic flex items-center">
        <XCircle size={12} className="mr-1"/> {fallbackText}
      </span>
    );
  }

  if (errorMsg) {
    return (
      <span className="inline-flex flex-wrap items-center gap-2 text-xs">
        <span className="text-red-600 font-medium inline-flex items-center gap-1">
          <XCircle size={12} /> {errorMsg}
        </span>
        <button
          type="button"
          onClick={handleClick}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-red-50 hover:bg-red-100 text-red-700 font-semibold border border-red-200 transition-colors"
        >
          <RotateCcw size={11} /> Retry
        </button>
      </span>
    );
  }

  const isBase64 = path?.startsWith('data:');

  return (
    <a
      href="#"
      onClick={handleClick}
      className={className}
    >
      {children || (
        <>
          <FileText size={14} className="mr-2 text-blue-500 group-hover:scale-110 transition-transform" /> 
          View Document {isBase64 ? '(Local)' : ''}
        </>
      )}
    </a>
  );
};

export default SecureDocumentLink;

interface SecureImageProps {
  path: string;
  className?: string;
  alt?: string;
}

export const SecureImage: React.FC<SecureImageProps> = ({ path: rawPath, className, alt }) => {
  const [url, setUrl] = useState<string | null>(null);

  // Sanitize: extract storagePath from object if accidentally passed
  const path = typeof rawPath === 'object' && rawPath !== null && 'storagePath' in (rawPath as any)
    ? (rawPath as any).storagePath
    : (typeof rawPath === 'string' ? rawPath : '');

  useEffect(() => {
    let isMounted = true;
    let blobUrlToRevoke: string | null = null;

    if (!path) {
      if (isMounted) setUrl(null);
      return;
    }
    
    const SAFE_DATA_IMAGE_RE = /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;
    if (/^https?:\/\//i.test(path) || SAFE_DATA_IMAGE_RE.test(path)) {
      if (isMounted) setUrl(path);
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(path)) {
      if (isMounted) setUrl(null);
    } else {
      getSecureURL(path)
        .then(signedUrl => {
          if (isMounted) {
            setUrl(signedUrl);
            if (signedUrl && signedUrl.startsWith('blob:')) {
              blobUrlToRevoke = signedUrl;
            }
          } else {
            revokeSecureURL(signedUrl);
          }
        })
        .catch(err => {
          console.error("Failed to fetch secure image", err);
          if (isMounted) setUrl(null);
        });
    }

    return () => { 
      isMounted = false; 
      if (blobUrlToRevoke) {
        revokeSecureURL(blobUrlToRevoke);
      }
    };
  }, [path]);

  if (!url) {
    return <div className={`animate-pulse bg-gray-200 border border-gray-300 flex items-center justify-center ${className}`}>
        <ImageIcon size={24} className="text-gray-400 opacity-20" />
    </div>;
  }
  
  return <img src={url} alt={alt} className={className} />;
};

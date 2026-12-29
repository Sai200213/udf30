import React, { useState, useRef, useEffect } from 'react';
import { EmployeeFieldProps } from '../../types';
import DocumentCaptureModal from '../common/DocumentCaptureModal';
import { Camera, Upload, FileText, CheckCircle2, Crop, Trash2, AlertCircle, Eye, Loader2 } from 'lucide-react';
import Button from '../common/Button';
import { ref, getBlob } from 'firebase/storage';
import { storage, ensureAuthenticated } from '../../src/firebase/config';
import { uploadSubmissionDocument, autoCompressFile, getSecureURL } from '../../src/services/storageService';

const MAX_UNCOMPRESSED_CEILING = 15 * 1024 * 1024;

const EmployeeFileUploadField: React.FC<EmployeeFieldProps> = ({ field, value, onChange, error, disabled, draftId, ensureDraftId, deferStorageDelete }) => {
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [modalMode, setModalMode] = useState<'select' | 'camera' | 'crop'>('select');
  const [modalImageSrc, setModalImageSrc] = useState<string | null>(null);
  const [localThumbnail, setLocalThumbnail] = useState<string | null>(null);
  const [resolvedUrl, setResolvedUrl] = useState<string | null>(null);
  const [isResolving, setIsResolving] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const thumbnailReaderRef = useRef<FileReader | null>(null);
  const thumbnailGenRef = useRef(0);

  // Track created local URLs to revoke them and avoid memory leaks
  const objectUrlsRef = useRef<string[]>([]);
  const createLocalUrl = (blobOrFile: Blob | File) => {
    const url = URL.createObjectURL(blobOrFile);
    objectUrlsRef.current.push(url);
    return url;
  };

  useEffect(() => {
    return () => {
      thumbnailGenRef.current += 1;
      if (thumbnailReaderRef.current && thumbnailReaderRef.current.readyState === FileReader.LOADING) {
        try { thumbnailReaderRef.current.abort(); } catch {}
      }
      // Revoke all created URLs on unmount
      objectUrlsRef.current.forEach((url) => {
        try {
          URL.revokeObjectURL(url);
        } catch (e) {
          console.error("Failed to revoke URL:", e);
        }
      });
    };
  }, []);

  // Helper: format file size
  const formatFileSize = (bytes: number): string => {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  };

  // Helper: extract original file name from storage path
  const getCleanFileName = (path: string): string => {
    if (!path) return '';
    const parts = path.split('/');
    const lastPart = parts[parts.length - 1];
    // Remove timestamp prefix e.g., 1779715159_
    const underscoreIdx = lastPart.indexOf('_');
    if (underscoreIdx !== -1) {
      return lastPart.substring(underscoreIdx + 1);
    }
    return lastPart;
  };

  // Convert local File to Data URL for thumbnail preview
  const generateThumbnail = (file: File) => {
    const gen = ++thumbnailGenRef.current;
    if (thumbnailReaderRef.current && thumbnailReaderRef.current.readyState === FileReader.LOADING) {
      try { thumbnailReaderRef.current.abort(); } catch {}
    }
    if (file.type.startsWith('image/') || /\.(jpg|jpeg|png|webp)$/i.test(file.name)) {
      const reader = new FileReader();
      thumbnailReaderRef.current = reader;
      reader.onload = () => {
        if (gen === thumbnailGenRef.current) {
          setLocalThumbnail(reader.result as string);
        }
      };
      reader.onerror = () => {
        console.error("Thumbnail read error:", reader.error);
        if (gen === thumbnailGenRef.current) {
          setLocalThumbnail(null);
        }
      };
      reader.readAsDataURL(file);
    } else {
      thumbnailReaderRef.current = null;
      setLocalThumbnail(null);
    }
  };

  // Resolve storage paths or Files to local/cloud urls
  useEffect(() => {
    let active = true;

    // Extract actual string path or file
    const valPath = typeof value === 'object' && value !== null && 'storagePath' in value
      ? value.storagePath
      : value;

    if (valPath instanceof File) {
      generateThumbnail(valPath);
      setResolvedUrl(null);
    } else if (typeof valPath === 'string' && valPath.trim() !== '') {
      // Check if it's already an http/data/blob URL
      if (valPath.startsWith('http') || valPath.startsWith('data:') || valPath.startsWith('blob:')) {
        const isImg = /\.(jpg|jpeg|png|webp)$/i.test(valPath) || valPath.includes('GoogleProfile') || valPath.includes('photo');
        setResolvedUrl(valPath);
        if (isImg) {
          setLocalThumbnail(valPath);
        } else {
          setLocalThumbnail(null);
        }
      } else {
        setIsResolving(true);
        const getUrl = async () => {
          try {
            const isImg = /\.(jpg|jpeg|png|webp)$/i.test(valPath) || valPath.includes('GoogleProfile') || valPath.includes('photo');
            const secureUrl = await getSecureURL(valPath);
            if (active && secureUrl) {
              setResolvedUrl(secureUrl);
              if (isImg) {
                setLocalThumbnail(secureUrl);
              } else {
                setLocalThumbnail(null);
              }
            } else if (active) {
              setResolvedUrl(null);
              setLocalThumbnail(null);
            }
          } catch (err) {
            console.error("Failed to resolve storage URL:", err);
          } finally {
            if (active) setIsResolving(false);
          }
        };
        getUrl();
      }
    } else {
      setResolvedUrl(null);
      setLocalThumbnail(null);
    }
    return () => {
      active = false;
    };
  }, [value]);

  // Background upload logic
  const startBackgroundUpload = async (file: File) => {
    // 0. Validate against field.allowedFileTypes if configured in Form Builder (UDF-AUD-265)
    if (field.allowedFileTypes && field.allowedFileTypes.trim()) {
      const allowed = field.allowedFileTypes.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
      const ext = '.' + (file.name.split('.').pop() || '').toLowerCase();
      const mime = (file.type || '').toLowerCase();
      const matches = allowed.some(rule => {
        if (rule.startsWith('.')) return ext === rule;
        if (rule.endsWith('/*')) {
          const base = rule.slice(0, -2);
          return mime.startsWith(base);
        }
        return mime === rule || ext === '.' + rule;
      });
      if (!matches) {
        alert(`Invalid file format. Allowed types: ${field.allowedFileTypes}`);
        return;
      }
    }

    // 1. Validate file extension and MIME type
    const isImage = file.type.startsWith('image/') || /\.(jpg|jpeg|png|webp)$/i.test(file.name);
    const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
    if (!isImage && !isPdf) {
      alert("Invalid file format. Only JPG, PNG, WEBP images and PDF documents are allowed.");
      return;
    }

    setUploadError(null);
    // 2. Validate absolute maximum uncompressed ceiling (15MB)
    if (file.size > MAX_UNCOMPRESSED_CEILING) {
      setUploadError("File size exceeds 15MB limit. Please choose a smaller file.");
      return;
    }

    // 2b. Enforce 1–2 page limit for PDF uploads (UDF-AUD-72 user policy)
    if (isPdf) {
      try {
        const { PDFDocument } = await import('pdf-lib');
        const pdfBytes = await file.arrayBuffer();
        const pdfDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
        const pageCount = pdfDoc.getPageCount();
        if (pageCount > 2) {
          setUploadError(`Only 1 to 2 page PDFs are allowed for this document (selected file has ${pageCount} pages). Please upload a 1–2 page PDF.`);
          return;
        }
      } catch (pdfInspectErr) {
        console.warn("Could not inspect PDF page count prior to upload:", pdfInspectErr);
        setUploadError("Could not verify PDF page count. Please upload a valid, unlocked 1 to 2 page PDF.");
        return;
      }
    }

    const maxMB = field.maxFileSizeMB || 5;
    const previousStoragePath =
      typeof value === 'object' && value !== null && 'storagePath' in value
        ? String((value as any).storagePath || '')
        : (typeof value === 'string' ? value : '');

    setIsUploading(true);
    setUploadProgress(0);
    try {
      // 3. Auto-compress files (images and PDFs) client-side before checking limit and uploading
      const fileToUpload = await autoCompressFile(file);

      if (fileToUpload.size > maxMB * 1024 * 1024) {
        setUploadError(`File size (${(fileToUpload.size / (1024 * 1024)).toFixed(2)}MB) exceeds limit of ${maxMB}MB even after compression.`);
        return;
      }

      // Always resolve a persistent UDF-... draft/application ID before uploading so files never split under ownerUid
      let targetDraftId = draftId || '';
      if (!targetDraftId && ensureDraftId) {
        targetDraftId = await ensureDraftId();
      }
      if (!targetDraftId) {
        throw new Error('Could not initialize your application ID before uploading. Please check your connection and try again.');
      }

      const path = await uploadSubmissionDocument(
        field.id,
        fileToUpload,
        (percent) => setUploadProgress(percent),
        targetDraftId,
        { skipCompression: true }
      );
      if (
        !deferStorageDelete &&
        previousStoragePath &&
        previousStoragePath !== path &&
        (previousStoragePath.startsWith('onboarding/') ||
          previousStoragePath.startsWith('submissions/') ||
          previousStoragePath.startsWith('draft_submissions/'))
      ) {
        import('../../src/services/storageService')
          .then(({ deleteStorageFile }) => deleteStorageFile(previousStoragePath))
          .catch((delErr) => console.warn("Could not delete replaced file from storage:", delErr));
      }
      onChange(field.id, path);
    } catch (err: any) {
      console.error("Background upload failed:", err);
      setUploadError(`File upload failed: ${err.message || err}`);
      // Keep previously valid document intact when a replacement upload fails
    } finally {
      setIsUploading(false);
      setUploadProgress(null);
    }
  };

  // Handle direct file upload selection
  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    if (file.size > MAX_UNCOMPRESSED_CEILING) {
      setUploadError("File size exceeds 15MB limit. Please choose a smaller file.");
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }

    if (file.type.startsWith('image/') || /\.(jpg|jpeg|png|webp)$/i.test(file.name)) {
      // It's an image: automatically prompt them to crop it!
      const reader = new FileReader();
      reader.onload = () => {
        setModalImageSrc(reader.result as string);
        setModalMode('crop');
        setIsModalOpen(true);
      };
      reader.onerror = () => {
        console.error("Image file read error:", reader.error);
        alert("Could not read the selected image file. Please try selecting a different file.");
      };
      reader.readAsDataURL(file);
    } else {
      // It's a PDF: background upload
      startBackgroundUpload(file);
    }
    // Reset file input value so same file can be selected again
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  // Handle Drag & Drop
  const [isDragging, setIsDragging] = useState(false);
  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  };
  const handleDragLeave = () => {
    setIsDragging(false);
  };
  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (disabled || isUploading || isResolving) return;

    const file = e.dataTransfer.files?.[0];
    if (!file) return;

    if (file.size > MAX_UNCOMPRESSED_CEILING) {
      setUploadError("File size exceeds 15MB limit. Please choose a smaller file.");
      return;
    }

    if (file.type.startsWith('image/') || /\.(jpg|jpeg|png|webp)$/i.test(file.name)) {
      const reader = new FileReader();
      reader.onload = () => {
        setModalImageSrc(reader.result as string);
        setModalMode('crop');
        setIsModalOpen(true);
      };
      reader.onerror = () => {
        console.error("Dropped image read error:", reader.error);
        alert("Could not read the dropped image file. Please try selecting a different file.");
      };
      reader.readAsDataURL(file);
    } else {
      startBackgroundUpload(file);
    }
  };

  // Callback when DocumentCaptureModal crop is saved
  const handleModalConfirm = (croppedFile: File) => {
    startBackgroundUpload(croppedFile);
  };

  // Open cropper for existing local or resolved image
  const handleOpenExistingCropper = () => {
    const srcToUse = localThumbnail || resolvedUrl;
    if (srcToUse) {
      setModalImageSrc(srcToUse);
      setModalMode('crop');
      setIsModalOpen(true);
    } else if (value instanceof File) {
      const reader = new FileReader();
      reader.onload = () => {
        setModalImageSrc(reader.result as string);
        setModalMode('crop');
        setIsModalOpen(true);
      };
      reader.onerror = () => {
        console.error("Existing image read error:", reader.error);
        alert("Could not open the image for cropping. Please re-upload it.");
      };
      reader.readAsDataURL(value);
    }
  };

  // Support both direct path strings and objects of shape { storagePath, driveUrl }
  const valPath = typeof value === 'object' && value !== null && 'storagePath' in value
    ? value.storagePath
    : (typeof value === 'string' ? value : null);

  const isStringVal = typeof valPath === 'string';
  const fileName = isStringVal ? getCleanFileName(valPath) : (value instanceof File ? value.name : '');
  const fileSize = value instanceof File ? value.size : 0;
  const isImage = (isStringVal && /\.(jpg|jpeg|png|webp)$/i.test(valPath)) || (value instanceof File && value.type.startsWith('image/')) || localThumbnail !== null;

  return (
    <div className="mb-6 animate-in fade-in duration-200">
      <label className="text-sm font-semibold text-gray-700 mb-2 block flex items-center justify-between">
        <span>
          {field.label}
          {field.isMandatory && <span className="text-red-500 ml-1">*</span>}
        </span>
        {field.maxFileSizeMB && (
          <span className="text-xs font-normal text-gray-400">Max size: {field.maxFileSizeMB}MB</span>
        )}
      </label>

      {/* Hidden native input */}
      <input
        type="file"
        ref={fileInputRef}
        onChange={handleFileChange}
        accept="image/*,application/pdf"
        className="hidden"
        disabled={disabled || isUploading || isResolving}
      />

      {/* NO FILE SELECTED STATE */}
      {!value && !isUploading ? (
        <div
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`border-2 border-dashed rounded-2xl p-6 text-center transition-all ${
            isDragging
              ? 'border-blue-500 bg-blue-50/50'
              : error
              ? 'border-red-300 bg-red-50/30'
              : 'border-gray-300 hover:border-blue-400 bg-gray-50/40 hover:bg-gray-50/70'
          }`}
        >
          <div className="w-12 h-12 bg-white rounded-xl shadow-sm border border-gray-100 flex items-center justify-center mx-auto mb-4 text-gray-400">
            <Upload size={22} />
          </div>

          <p className="text-sm font-medium text-gray-700 mb-1">
            Drag and drop document, or capture using your camera
          </p>
          <p className="text-xs text-gray-400 mb-5">
            Supports PDF, JPG, PNG & WebP
          </p>

          <div className="flex flex-wrap gap-3 justify-center items-center">
            <Button
              type="button"
              onClick={() => {
                setModalMode('camera');
                setModalImageSrc(null);
                setIsModalOpen(true);
              }}
              variant="secondary"
              size="sm"
              disabled={disabled || isResolving}
              className="bg-white hover:bg-gray-50 text-blue-600 border-blue-200 hover:border-blue-300 flex items-center gap-2 rounded-xl py-2 px-4 shadow-sm"
            >
              <Camera size={16} />
              Use Camera Scanner
            </Button>

            <Button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              variant="secondary"
              size="sm"
              disabled={disabled || isResolving}
              className="bg-white hover:bg-gray-50 text-gray-700 border-gray-200 flex items-center gap-2 rounded-xl py-2 px-4 shadow-sm"
            >
              <Upload size={16} />
              Choose File
            </Button>
          </div>
        </div>
      ) : isUploading ? (
        /* UPLOADING STATE */
        <div className="border-2 border-dashed rounded-2xl p-6 text-center bg-blue-50/20 border-blue-200 flex flex-col items-center justify-center">
          <Loader2 size={32} className="animate-spin text-blue-500 mb-2" />
          <p className="text-sm font-medium text-blue-700">Uploading to secure draft storage...</p>
          {uploadProgress !== null && (
            <div className="w-48 bg-gray-200 h-1.5 rounded-full mt-3 overflow-hidden mx-auto">
              <div
                className="bg-blue-500 h-1.5 rounded-full transition-all duration-300"
                style={{ width: `${uploadProgress}%` }}
              ></div>
            </div>
          )}
        </div>
      ) : (
        /* FILE SELECTED / COMPLETED STATE */
        <div className={`border-2 rounded-2xl p-4 bg-white flex flex-col md:flex-row items-center gap-4 shadow-sm transition-all ${
          error ? 'border-red-300' : 'border-gray-200 hover:border-gray-300'
        }`}>
          {/* File Thumbnail Preview */}
          <div className="w-20 h-20 rounded-xl bg-gray-50 border border-gray-100 flex items-center justify-center overflow-hidden flex-shrink-0 relative group">
            {isResolving ? (
              <Loader2 size={20} className="animate-spin text-gray-400" />
            ) : isImage && localThumbnail ? (
              <img
                src={localThumbnail}
                alt="Document Thumbnail"
                className="w-full h-full object-cover rounded-xl"
              />
            ) : (
              <div className="text-red-500 flex flex-col items-center gap-1">
                <FileText size={28} />
                <span className="text-[10px] font-bold uppercase tracking-wider">PDF</span>
              </div>
            )}
          </div>

          {/* File Metadata */}
          <div className="flex-1 min-w-0 text-center md:text-left">
            <div className="flex items-center justify-center md:justify-start gap-2 mb-1">
              <CheckCircle2 size={16} className="text-green-500 flex-shrink-0" />
              <span className="text-sm font-semibold text-gray-800 truncate block">
                {fileName}
              </span>
            </div>
            <p className="text-xs text-gray-400 font-mono">
              {isResolving ? 'Resolving secure link...' : (fileSize > 0 ? formatFileSize(fileSize) : 'Cloud Draft Sync Complete')}
            </p>
            {isImage && !isStringVal && (
              <p className="text-[11px] text-amber-600 font-medium mt-1.5 flex items-center justify-center md:justify-start gap-1">
                <AlertCircle size={12} />
                Verify cropping and rotation for OCR text clarity
              </p>
            )}
          </div>

          {/* Interactive Document Toolbar */}
          <div className="flex items-center gap-2 flex-shrink-0 w-full md:w-auto justify-center">
            {value && (
              <Button
                type="button"
                onClick={async () => {
                  const valPath = typeof value === 'object' && value !== null && 'storagePath' in value
                    ? value.storagePath
                    : value;

                  if (valPath instanceof File) {
                    const localUrl = URL.createObjectURL(valPath);
                    window.open(localUrl, '_blank', 'noopener,noreferrer');
                    setTimeout(() => URL.revokeObjectURL(localUrl), 60000);
                  } else if (typeof valPath === 'string') {
                    // H-55: Allow only safe http(s), blob, raster image data URLs, and PDF data URLs
                    if (/^(https?:\/\/|blob:|data:(image\/(png|jpeg|jpg|webp)|application\/pdf);base64,)/i.test(valPath)) {
                      window.open(valPath, '_blank', 'noopener,noreferrer');
                    } else if (valPath.startsWith('data:')) {
                      setUploadError('This file format cannot be previewed safely.');
                    } else if (resolvedUrl) {
                      window.open(resolvedUrl, '_blank', 'noopener,noreferrer');
                    } else {
                      setIsResolving(true);
                      try {
                        const secureUrl = await getSecureURL(valPath);
                        if (secureUrl) {
                          setResolvedUrl(secureUrl);
                          window.open(secureUrl, '_blank', 'noopener,noreferrer');
                        } else {
                          throw new Error("Could not obtain secure document URL");
                        }
                      } catch (err) {
                        console.error("Failed to view secure document:", err);
                        setUploadError("Failed to view document.");
                      } finally {
                        setIsResolving(false);
                      }
                    }
                  }
                }}
                variant="secondary"
                size="sm"
                className="bg-white hover:bg-gray-50 text-blue-600 border-blue-200 hover:border-blue-300 flex items-center gap-2 rounded-xl py-2 px-3.5 shadow-sm"
              >
                <Eye size={14} />
                {isResolving ? 'Loading...' : 'View File'}
              </Button>
            )}

            {isImage && (Boolean(localThumbnail) || Boolean(resolvedUrl) || value instanceof File) && (
              <Button
                type="button"
                onClick={handleOpenExistingCropper}
                variant="secondary"
                size="sm"
                disabled={disabled}
                className="bg-white hover:bg-gray-50 text-blue-600 border-blue-200 hover:border-blue-300 flex items-center gap-2 rounded-xl py-2 px-3.5 shadow-sm"
              >
                <Crop size={14} />
                Crop / Adjust
              </Button>
            )}

            <Button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              variant="secondary"
              size="sm"
              disabled={disabled || isUploading || isResolving}
              className="bg-white hover:bg-gray-50 text-gray-700 border-gray-200 flex items-center gap-2 rounded-xl py-2 px-3.5 shadow-sm"
              title="Replace this document with another file"
            >
              <Upload size={14} />
              Replace
            </Button>

            <Button
              type="button"
              onClick={async () => {
                setUploadError(null);
                if (fileInputRef.current) fileInputRef.current.value = '';
                if (
                  !deferStorageDelete &&
                  valPath &&
                  typeof valPath === 'string' &&
                  (valPath.startsWith('onboarding/') ||
                    valPath.startsWith('submissions/') ||
                    valPath.startsWith('draft_submissions/'))
                ) {
                  try {
                    const { deleteStorageFile } = await import('../../src/services/storageService');
                    await deleteStorageFile(valPath);
                  } catch (e) {
                    console.warn("Could not delete removed file from storage:", e);
                  }
                }
                onChange(field.id, null);
                setLocalThumbnail(null);
                setResolvedUrl(null);
              }}
              variant="secondary"
              size="sm"
              disabled={disabled || isUploading || isResolving}
              className="bg-white hover:bg-red-50 text-red-600 border-red-100 hover:border-red-200 flex items-center gap-2 rounded-xl py-2 px-3.5 shadow-sm"
            >
              <Trash2 size={14} />
              Remove
            </Button>
          </div>
        </div>
      )}

      {/* Validation Feedback */}
      {(error || uploadError) && (
        <p className="mt-1.5 text-xs text-red-600 font-medium flex items-center gap-1" id={`${field.id}-error`}>
          <AlertCircle size={12} />
          {error || uploadError}
        </p>
      )}

      {/* Document Scanner & Crop Modal Frame */}
      <DocumentCaptureModal
        isOpen={isModalOpen}
        onClose={() => setIsModalOpen(false)}
        onConfirm={handleModalConfirm}
        fieldLabel={field.label}
        maxSizeMB={field.maxFileSizeMB}
        initialMode={modalMode}
        initialImageSrc={modalImageSrc}
      />
    </div>
  );
};

export default EmployeeFileUploadField;

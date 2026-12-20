
import { Component, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { AudioService } from '../../services/audio.service';

interface UploadedPart {
  PartNumber: number;
  ETag: string;
}

@Component({
  selector: 'app-audio-upload',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './audio_upload.html',
  styleUrl: './audio_upload.css'
})
export class AudioUpload {

  private audioService = inject(AudioService);

  readonly maxFileSize = 5 * 1024 * 1024 * 1024;
  readonly chunkSize = 16 * 1024 * 1024;
  readonly concurrency = 3;
  readonly maxRetries = 3;

  title = '';
  description = '';
  category = '';

  selectedFile: File | null = null;

  uploading = false;
  cancelling = false;
  progress = 0;
  uploadedBytes = 0;

  statusMessage = '';
  errorMessage = '';
  successMessage = '';

  private sessionId: string | null = null;
  private cancelRequested = false;
  private activeControllers = new Set<AbortController>();

  categories = [
    'Lecture',
    'Islamic',
    'Educational',
    'Speech',
    'Podcast',
    'Other'
  ];

  get formattedSize(): string {
    if (!this.selectedFile) return '';

    return this.formatFileSize(this.selectedFile.size);
  }

  get canUpload(): boolean {
    return !!this.selectedFile &&
      !!this.title.trim() &&
      !this.uploading;
  }

  onFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];

    this.errorMessage = '';
    this.successMessage = '';

    if (!file) {
      this.selectedFile = null;
      return;
    }

    if (file.size <= 0) {
      this.errorMessage = 'The selected file is empty.';
      input.value = '';
      this.selectedFile = null;
      return;
    }

    if (file.size > this.maxFileSize) {
      this.errorMessage = 'Maximum allowed file size is 5 GB.';
      input.value = '';
      this.selectedFile = null;
      return;
    }

    const mimeType = this.getAudioMimeType(file);

    if (!mimeType.startsWith('audio/')) {
      this.errorMessage = 'Please select a valid audio file.';
      input.value = '';
      this.selectedFile = null;
      return;
    }

    this.selectedFile = file;

    if (!this.title.trim()) {
      this.title = file.name.replace(/\.[^/.]+$/, '');
    }
  }

  private getAudioMimeType(file: File): string {
    if (file.type.startsWith('audio/')) {
      return file.type;
    }

    const extension = file.name.split('.').pop()?.toLowerCase();

    const mimeTypes: Record<string, string> = {
      mp3: 'audio/mpeg',
      wav: 'audio/wav',
      m4a: 'audio/mp4',
      aac: 'audio/aac',
      ogg: 'audio/ogg',
      opus: 'audio/ogg',
      flac: 'audio/flac',
      weba: 'audio/webm',
      webm: 'audio/webm'
    };

    return mimeTypes[extension ?? ''] ?? 'application/octet-stream';
  }

  async startUpload(): Promise<void> {
    if (!this.selectedFile || !this.title.trim()) {
      this.errorMessage = 'Please select a file and enter a title.';
      return;
    }

    const file = this.selectedFile;
    const mimeType = this.getAudioMimeType(file);

    if (!mimeType.startsWith('audio/')) {
      this.errorMessage = 'Unsupported audio file type.';
      return;
    }

    this.uploading = true;
    this.cancelling = false;
    this.cancelRequested = false;

    this.progress = 0;
    this.uploadedBytes = 0;
    this.errorMessage = '';
    this.successMessage = '';
    this.statusMessage = 'Initializing upload...';

    this.sessionId = null;
    this.activeControllers.clear();

    try {
      // 1. Create upload session.
      const createResult =
        await this.audioService.callAudioFunction('create', {
          title: this.title.trim(),
          description: this.description.trim() || null,
          category: this.category || null,
          fileName: file.name,
          mimeType,
          fileSize: file.size
        });

      this.sessionId = createResult.sessionId;

      if (!this.sessionId) {
        throw new Error('Upload session could not be created.');
      }

      if (this.cancelRequested) {
        throw new Error('Upload cancelled.');
      }

      // 2. Calculate chunks.
      const totalParts = Math.ceil(file.size / this.chunkSize);
      const uploadedParts: UploadedPart[] = [];

      let nextPartIndex = 0;
      let uploadFailure: unknown = null;

      this.statusMessage = 'Uploading audio chunks...';

      // 3. Each worker uploads one chunk at a time.
      const worker = async (): Promise<void> => {
        while (
          !this.cancelRequested &&
          !uploadFailure &&
          nextPartIndex < totalParts
        ) {
          const partIndex = nextPartIndex++;
          const partNumber = partIndex + 1;

          const start = partIndex * this.chunkSize;
          const end = Math.min(start + this.chunkSize, file.size);
          const chunk = file.slice(start, end);

          let completed = false;
          let lastError: unknown = null;

          for (
            let attempt = 1;
            attempt <= this.maxRetries && !completed;
            attempt++
          ) {
            if (this.cancelRequested || uploadFailure) break;

            const controller = new AbortController();
            this.activeControllers.add(controller);

            try {
              // Request signed URL.
              const signedResult =
                await this.audioService.callAudioFunction(
                  'sign-part',
                  {
                    sessionId: this.sessionId,
                    partNumber
                  }
                );

              if (this.cancelRequested) break;

              // Upload directly to Backblaze.
              const response = await fetch(
                signedResult.uploadUrl,
                {
                  method: 'PUT',
                  body: chunk,
                  signal: controller.signal
                }
              );

              if (!response.ok) {
                throw new Error(
                  `Part ${partNumber} upload failed (${response.status}).`
                );
              }

              const etag = response.headers.get('ETag');

              if (!etag) {
                throw new Error(
                  'ETag is missing. Check Backblaze CORS exposed headers.'
                );
              }

              uploadedParts.push({
                PartNumber: partNumber,
                ETag: etag
              });

              this.uploadedBytes += chunk.size;

              this.progress = Math.round(
                (this.uploadedBytes / file.size) * 100
              );

              completed = true;

            } catch (error) {
              lastError = error;

              if (this.cancelRequested) break;

              if (controller.signal.aborted) break;

              if (attempt < this.maxRetries) {
                this.statusMessage =
                  `Retrying chunk ${partNumber} (${attempt + 1}/${this.maxRetries})...`;
              }

            } finally {
              this.activeControllers.delete(controller);
            }
          }

          if (!completed && !this.cancelRequested) {
            uploadFailure =
              lastError ?? new Error(`Chunk ${partNumber} failed.`);
          }
        }
      };

      // 4. Run three workers concurrently.
      const workers = Array.from(
        { length: Math.min(this.concurrency, totalParts) },
        () => worker()
      );

      await Promise.allSettled(workers);

      if (this.cancelRequested) {
        throw new Error('Upload cancelled.');
      }

      if (uploadFailure) {
        throw uploadFailure;
      }

      if (uploadedParts.length !== totalParts) {
        throw new Error('Some audio chunks were not uploaded.');
      }

      // 5. Complete multipart upload and save metadata.
      this.statusMessage = 'Finalizing audio upload...';

      uploadedParts.sort(
        (a, b) => a.PartNumber - b.PartNumber
      );

      const completeResult =
        await this.audioService.callAudioFunction('complete', {
          sessionId: this.sessionId,
          parts: uploadedParts
        });

      if (!completeResult.success) {
        throw new Error('Audio upload could not be finalized.');
      }

      this.progress = 100;
      this.statusMessage = 'Upload completed successfully!';
      this.successMessage =
        `${file.name} has been uploaded successfully.`;

      this.sessionId = null;

    } catch (error) {
      if (this.sessionId) {
        try {
          await this.audioService.callAudioFunction('abort', {
            sessionId: this.sessionId
          });
        } catch (abortError) {
          console.error('Upload cleanup failed:', abortError);
        }
      }

      this.errorMessage =
        this.cancelRequested
          ? 'Upload cancelled.'
          : error instanceof Error
            ? error.message
            : 'Audio upload failed.';

      this.statusMessage = '';

    } finally {
      this.activeControllers.clear();
      this.uploading = false;
      this.cancelling = false;
      this.cancelRequested = false;
      this.sessionId = null;
    }
  }

  cancelUpload(): void {
    if (!this.uploading || this.cancelling) return;

    this.cancelling = true;
    this.cancelRequested = true;
    this.statusMessage = 'Cancelling upload...';

    // Stop in-flight browser requests.
    for (const controller of this.activeControllers) {
      controller.abort();
    }
  }

  resetForm(): void {
    if (this.uploading) return;

    this.selectedFile = null;
    this.title = '';
    this.description = '';
    this.category = '';

    this.progress = 0;
    this.uploadedBytes = 0;

    this.errorMessage = '';
    this.successMessage = '';
    this.statusMessage = '';
  }

  formatFileSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;

    if (bytes < 1024 * 1024) {
      return `${(bytes / 1024).toFixed(2)} KB`;
    }

    if (bytes < 1024 * 1024 * 1024) {
      return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    }

    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
}

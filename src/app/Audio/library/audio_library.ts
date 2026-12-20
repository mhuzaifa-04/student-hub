import { Component, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import {
  AudioService,
  AudioRecording
} from '../../services/audio.service';

@Component({
  selector: 'app-audio-library',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './audio_library.html',
  styleUrl: './audio_library.css'
})
export class AudioLibrary implements OnInit {

  private audioService = inject(AudioService);

  recordings: AudioRecording[] = [];

  loading = true;
  errorMessage = '';
  loadingPlaybackId: string | null = null;

  activePlaybackUrl: string | null = null;
  activeRecordingTitle = '';
  activeRecordingId: string | null = null;

  ngOnInit(): void {
    this.loadRecordings();
  }

  async loadRecordings(): Promise<void> {
    this.loading = true;
    this.errorMessage = '';

    try {
      this.recordings = await this.audioService.getRecordings();
    } catch (error) {
      this.errorMessage =
        error instanceof Error
          ? error.message
          : 'Unable to load audio recordings.';
    } finally {
      this.loading = false;
    }
  }

  async playRecording(recording: AudioRecording): Promise<void> {
    this.loadingPlaybackId = recording.id;
    this.errorMessage = '';

    try {
      const url = await this.audioService.getPlaybackUrl(recording.id);

      this.activePlaybackUrl = url;
      this.activeRecordingTitle = recording.title;
      this.activeRecordingId = recording.id;
    } catch (error) {
      this.errorMessage =
        error instanceof Error
          ? error.message
          : 'Unable to play this recording.';
    } finally {
      this.loadingPlaybackId = null;
    }
  }

  formatFileSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) {
      return `${(bytes / 1024).toFixed(1)} KB`;
    }

    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
}

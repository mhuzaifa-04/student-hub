
import { Injectable, inject } from '@angular/core';
import { SupabaseService } from './supabase.service';
import { environment } from '../../environments/environment';

export interface AudioRecording {
  id: string;
  title: string;
  description: string | null;
  category: string | null;
  file_name: string;
  file_path: string;
  file_size: number;
  mime_type: string;
  duration: number | null;
  uploaded_by: string;
  visibility: 'private' | 'public';
  created_at: string;
}

@Injectable({
  providedIn: 'root'
})
export class AudioService {

  private supabaseService = inject(SupabaseService);

  private readonly functionUrl =
    `${environment.supabaseUrl}/functions/v1/audio-manager`;

  readonly chunkSize = 16 * 1024 * 1024;
  readonly maxFileSize = 5 * 1024 * 1024 * 1024;

  async callAudioFunction(
    action: string,
    payload: Record<string, unknown> = {}
  ): Promise<any> {

    const { data, error } =
      await this.supabaseService.supabase.auth.getSession();

    if (error || !data.session?.access_token) {
      throw new Error('Please login to continue.');
    }

    const response = await fetch(this.functionUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${data.session.access_token}`,
        'apikey': environment.supabaseKey
      },
      body: JSON.stringify({
        ...payload,
        action
      })
    });

    const result = await response.json();

    if (!response.ok) {
      throw new Error(result.error || 'Audio operation failed.');
    }

    return result;
  }

  async getRecordings(): Promise<AudioRecording[]> {

    const { data, error } =
      await this.supabaseService.supabase
        .from('audio_recordings')
        .select(`
          id,
          title,
          description,
          category,
          file_name,
          file_path,
          file_size,
          mime_type,
          duration,
          uploaded_by,
          visibility,
          created_at
        `)
        .order('created_at', { ascending: false });

    if (error) {
      throw new Error(error.message);
    }

    return (data ?? []) as AudioRecording[];
  }

  async getPlaybackUrl(recordingId: string): Promise<string> {

    const result = await this.callAudioFunction('playback', {
      recordingId
    });

    if (!result.playbackUrl) {
      throw new Error('Unable to generate playback URL.');
    }

    return result.playbackUrl;
  }
}

import { Routes } from '@angular/router';

import { LoginComponent } from './auth/login/login';
import { SignupComponent } from './auth/signup/signup';

import { DashboardComponent } from './dashboard/dashboard';
import { TasksComponent } from './tasks/tasks';
import { NotesComponent } from './notes/notes';
import { ResourcesComponent } from './resources/resources';
import { Admin } from './admin/admin';
import { AudioUpload } from './Audio/upload/audio_upload';
import { AudioLibrary } from './Audio/library/audio_library';

import { authGuard } from './guards/auth.guard';
import { adminGuard } from './guards/admin.guard';
import { ForgotPassword } from './auth/forgot-password/forgot-password';
import { ResetPassword } from './auth/reset-password/reset-password';
import { guestGuard } from './guards/guest.guard';
import {ProfileComponent} from "./profile/profile";


export const routes: Routes = [

  // -------------------------
  // PUBLIC
  // -------------------------

  {
    path: 'login',
    component: LoginComponent,
    canActivate: [guestGuard]

  },

  {
    path: 'signup',
    component: SignupComponent,
    canActivate: [guestGuard]

  },

  {
    path: "forgot-password",
    component: ForgotPassword
  },

  {
  path: 'reset-password',
  component: ResetPassword
},

  // -------------------------
  // USER
  // -------------------------

  {
    path: 'dashboard',
    component: DashboardComponent,
    canActivate: [authGuard]
  },

  {
    path: 'tasks',
    component: TasksComponent,
    canActivate: [authGuard]
  },

  {
    path: 'notes',
    component: NotesComponent,
    canActivate: [authGuard]
  },

  {
    path: 'resources',
    component: ResourcesComponent,
    canActivate: [authGuard]
  },
  {
  path: 'profile',
  component: ProfileComponent,
  canActivate: [authGuard]
},
{
  path:'Audio/upload/audio_upload',
  component: AudioUpload,
  canActivate: [authGuard]
},
{
  path:'Audio/library/audio_library',
  component: AudioLibrary,
  canActivate: [
    authGuard,
    adminGuard
  ]
},


  // -------------------------
  // ADMIN
  // -------------------------

  {
    path: 'admin',
    component: Admin,
    canActivate: [
      authGuard,
      adminGuard
    ]
  },


  // -------------------------
  // DEFAULT
  // -------------------------

  {
    path: '',
    redirectTo: 'dashboard',
    pathMatch: 'full'
  },


  // -------------------------
  // UNKNOWN URL
  // -------------------------

  {
    path: '**',
    redirectTo: 'login'
  }

];
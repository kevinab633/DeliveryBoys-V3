import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { motion } from 'framer-motion';
import { Mail, Phone, Plus, LockKeyhole } from 'lucide-react';
import { useThemeStore } from '../stores/themeStore';
import { useAuthStore } from '../stores/authStore';
import { cn } from '../lib/utils';
import supabase, { supabaseAnonKey, supabaseUrl } from '../lib/supabase';
import { changeSignedInPassword } from '../lib/changePassword';

export default function Profile() {
  const dk = useThemeStore(s => s.theme === 'dark');
  const { user, updateProfile, addContact } = useAuthStore();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(user?.name || '');
  const [addingEmail, setAddingEmail] = useState(false);
  const [editingPhone, setEditingPhone] = useState(false);
  const [phoneDraft, setPhoneDraft] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [changingPassword, setChangingPassword] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordError, setPasswordError] = useState('');
  const [passwordSaved, setPasswordSaved] = useState(false);

  if (!user) return <div className="pt-20 min-h-screen flex items-center justify-center"><p>Please sign in.</p></div>;

  const inp = cn('w-full px-4 py-3 rounded-xl text-sm border transition', dk ? 'bg-surface-dark-3 border-white/10 text-white placeholder:text-white/30' : 'bg-gray-50 border-gray-200 text-gray-900');

  const savePassword = async (event: FormEvent) => {
    event.preventDefault();
    if (user.role !== 'customer' && user.role !== 'rider') return;
    setPasswordError(''); setPasswordSaved(false); setPasswordBusy(true);
    try {
      if (newPassword !== confirmPassword) throw new Error('Passwords do not match.');
      await changeSignedInPassword(supabase, { role: user.role, profileId: user.id, password: newPassword, currentPassword },
        { authUrl: supabaseUrl, anonKey: supabaseAnonKey });
      setCurrentPassword(''); setNewPassword(''); setConfirmPassword('');
      const current = useAuthStore.getState().user;
      if (current?.id !== user.id || current.role !== user.role) {
        throw new Error('Your password was changed, but your session changed. Please sign in again.');
      }
      setChangingPassword(false); setPasswordSaved(true);
    } catch (err) { setPasswordError(err instanceof Error ? err.message : 'Could not change your password. Please try again.'); }
    finally { setPasswordBusy(false); }
  };

  return (
    <div className="pt-20 min-h-screen">
      <section className={cn('py-8', dk ? 'bg-surface-dark' : 'bg-white')}>
        <div className="max-w-2xl mx-auto px-6">
          <h1 className={cn('text-3xl font-extrabold', dk ? 'text-white' : 'text-gray-900')}>My Profile</h1>
        </div>
      </section>
      <section className={cn('py-8', dk ? 'bg-surface-dark-2' : 'bg-gray-50')}>
        <div className="max-w-2xl mx-auto px-6">
          <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }}
            className={cn('p-8 rounded-2xl border', dk ? 'bg-surface-dark-3 border-white/5' : 'bg-white border-gray-200')}>
            <div className="flex items-center gap-4 mb-8">
              <div className="w-16 h-16 rounded-full bg-brand flex items-center justify-center text-white text-2xl font-bold">{user.name[0]}</div>
              <div>
                {editing ? (
                  <div className="flex gap-2">
                    <input value={name} onChange={e => setName(e.target.value)} className={inp} />
                    <button onClick={() => { updateProfile({ name }); setEditing(false); }} className="bg-brand text-white px-4 py-2 rounded-full text-sm font-bold">Save</button>
                  </div>
                ) : (
                  <div className="flex items-center gap-2">
                    <h2 className={cn('text-xl font-bold', dk ? 'text-white' : 'text-gray-900')}>{user.name}</h2>
                    <button onClick={() => setEditing(true)} className="text-brand text-sm font-bold">Edit</button>
                  </div>
                )}
                <span className="inline-block mt-1 px-3 py-0.5 rounded-full text-xs font-bold bg-brand/10 text-brand capitalize">{user.role}</span>
              </div>
            </div>

            <div className="space-y-4">
              {/* Email */}
              <div className={cn('p-4 rounded-xl border', dk ? 'border-white/5' : 'border-gray-100')}>
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Mail size={16} className="text-brand" />
                    <span className={cn('text-sm font-medium', dk ? 'text-white/70' : 'text-gray-700')}>Email</span>
                  </div>
                  {user.email ? (
                    <span className={cn('text-sm', dk ? 'text-white' : 'text-gray-900')}>{user.email}</span>
                  ) : addingEmail ? (
                    <div className="flex gap-2">
                      <input value={newEmail} onChange={e => setNewEmail(e.target.value)} placeholder="your@email.com" className={cn(inp, 'w-48')} />
                      <button onClick={() => { addContact('email', newEmail); setAddingEmail(false); }} className="bg-brand text-white px-3 py-1.5 rounded-full text-xs font-bold">Add</button>
                    </div>
                  ) : (
                    <button onClick={() => setAddingEmail(true)} className="flex items-center gap-1 text-brand text-sm font-bold"><Plus size={14} /> Add</button>
                  )}
                </div>
              </div>

              {/* Phone: can be added or edited */}
              <div className={cn('p-4 rounded-xl border', dk ? 'border-white/5' : 'border-gray-100')}>
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <Phone size={16} className="text-brand" />
                    <span className={cn('text-sm font-medium', dk ? 'text-white/70' : 'text-gray-700')}>Phone</span>
                  </div>
                  {editingPhone ? (
                    <div className="flex items-center gap-2">
                      <input value={phoneDraft} onChange={e => setPhoneDraft(e.target.value)} placeholder="0544188778" className={cn(inp, 'w-40')} />
                      <button onClick={() => { if (phoneDraft.trim()) addContact('phone', phoneDraft.trim()); setEditingPhone(false); }}
                        className="bg-brand text-white px-3 py-1.5 rounded-full text-xs font-bold">Save</button>
                      <button onClick={() => setEditingPhone(false)}
                        className={cn('px-2 py-1.5 text-xs font-bold', dk ? 'text-white/50' : 'text-gray-500')}>Cancel</button>
                    </div>
                  ) : user.phone ? (
                    <div className="flex items-center gap-3">
                      <span className={cn('text-sm', dk ? 'text-white' : 'text-gray-900')}>{user.phone}</span>
                      <button onClick={() => { setPhoneDraft(user.phone || ''); setEditingPhone(true); }}
                        className="text-brand text-sm font-bold">Edit</button>
                    </div>
                  ) : (
                    <button onClick={() => { setPhoneDraft(''); setEditingPhone(true); }}
                      className="flex items-center gap-1 text-brand text-sm font-bold"><Plus size={14} /> Add</button>
                  )}
                </div>
              </div>

              {(user.role === 'customer' || user.role === 'rider') && (
                <div className={cn('p-4 rounded-xl border', dk ? 'border-white/5' : 'border-gray-100')}>
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <LockKeyhole size={16} className="text-brand" />
                      <span className={cn('text-sm font-medium', dk ? 'text-white/70' : 'text-gray-700')}>Password</span>
                    </div>
                    {!changingPassword && <button type="button" onClick={() => { setPasswordError(''); setPasswordSaved(false); setChangingPassword(true); }}
                      className="text-brand text-sm font-bold">Change password</button>}
                  </div>
                  {passwordSaved && <p role="status" className="mt-3 text-sm text-green-600">Password changed. Use your new password the next time you sign in.</p>}
                  {changingPassword && <form onSubmit={savePassword} className="mt-4 space-y-3">
                    <p className={cn('text-xs', dk ? 'text-white/60' : 'text-gray-500')}>Enter your current password if your account requires it. Google-only accounts can leave it blank.</p>
                    <input className={inp} type="password" aria-label="Current password (if required)" autoComplete="current-password" value={currentPassword}
                      onChange={e => setCurrentPassword(e.target.value)} placeholder="Current password (if required)" />
                    <input className={inp} type="password" aria-label="New password" autoComplete="new-password" required minLength={8} maxLength={1024} value={newPassword}
                      onChange={e => setNewPassword(e.target.value)} placeholder="New password (at least 8 characters)" />
                    <input className={inp} type="password" aria-label="Confirm new password" autoComplete="new-password" required minLength={8} maxLength={1024} value={confirmPassword}
                      onChange={e => setConfirmPassword(e.target.value)} placeholder="Confirm new password" />
                    {passwordError && <p role="alert" className="text-sm text-red-500">{passwordError}</p>}
                    <div className="flex items-center gap-3">
                      <button type="submit" disabled={passwordBusy} className="bg-brand text-white px-4 py-2 rounded-full text-sm font-bold disabled:opacity-60">{passwordBusy ? 'Saving…' : 'Save password'}</button>
                      <button type="button" disabled={passwordBusy} onClick={() => { setChangingPassword(false); setPasswordError(''); setCurrentPassword(''); setNewPassword(''); setConfirmPassword(''); }}
                        className="text-sm font-bold text-brand disabled:opacity-60">Cancel</button>
                    </div>
                    <Link to={`/auth/password?role=${user.role}`} className="block text-sm font-semibold text-brand">Forgot your password?</Link>
                  </form>}
                </div>
              )}
            </div>
          </motion.div>
        </div>
      </section>
    </div>
  );
}

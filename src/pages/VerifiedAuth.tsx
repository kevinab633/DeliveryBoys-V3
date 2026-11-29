import { LoginPage, SignupPage, ManagerLoginPage } from './Auth';

// The optional development preview uses the same verified flows as the main
// app. It must not reintroduce an email-only or phone-only sign-in path.
export function VerifiedLoginPage({ manager = false }: { manager?: boolean }) {
  return manager ? <ManagerLoginPage /> : <LoginPage />;
}

export function VerifiedSignupPage() {
  return <SignupPage />;
}

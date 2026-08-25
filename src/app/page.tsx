import { redirect } from "next/navigation";
import { appUser } from "@/lib/app-auth";
import Dashboard from "@/components/dashboard";

export default async function Home() {
  const user = await appUser();
  if (!user) redirect("/login");
  return <Dashboard user={user} />;
}

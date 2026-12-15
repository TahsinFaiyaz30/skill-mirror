import { Shell } from "@/components/shell/shell";
import { MirrorLabStudio } from "@/components/mirror-lab/mirror-lab-studio";

export const metadata = {
  title: "Mirror Lab — Presence Studio",
  description:
    "Practice Mode on-device computer vision presence studio for eye contact, posture alignment, and calm delivery drills.",
};

export default async function MirrorLabPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const demoParam = params.demo;
  const initialDemo =
    demoParam === "1" ||
    demoParam === "true" ||
    (Array.isArray(demoParam) && demoParam.includes("1"));

  return (
    <Shell>
      <MirrorLabStudio initialDemo={initialDemo} />
    </Shell>
  );
}

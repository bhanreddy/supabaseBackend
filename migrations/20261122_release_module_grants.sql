INSERT INTO public.features (key, name, description)
VALUES
  ('attendance_self_service', 'Staff attendance rollout', 'Attendance receipt recovery and staff profile completion'),
  ('paperforge_banks', 'PaperForge banks', 'Reusable question banks and paper templates'),
  ('secure_media', 'Secure media', 'Authenticated QR media playback'),
  ('fluency_improver', 'MAXX Fluency', 'Student reading practice'),
  ('school_copilot', 'SchoolIMS Copilot', 'School administrator Copilot')
ON CONFLICT (key) DO NOTHING;

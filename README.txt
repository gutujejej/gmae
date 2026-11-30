Updated files only. Copy each file into the same folder of your project.

sql/       run in Supabase SQL Editor, in this order:
           1) invite-contest.sql  2) daily-coupon.sql  3) support-username.sql
backend/   server.js, game-admin.js, payments.js (replace)
           coupon-image.js, daily-coupon.js, invite-contest.js, profile.js (new)
frontend/  games.html (replace)
           leaderboard.html, contest-admin.html, daily-coupon-admin.html (new)
game-admin.js (project root) - only if your deploy uses the root copy; otherwise skip.

Then push backend to Railway and frontend to Vercel.
In the games Admin > Settings, enter the support username for the Chat button.
Open /contest-admin to create the contest, and /daily-coupon-admin to set up the daily coupon.

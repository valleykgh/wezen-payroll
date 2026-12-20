"use client";
import {MicrosoftAdminAccess} from "@/components/shared/MicrosoftAdminAccess";
import {STAFFING_API_BASE_URL} from "@/lib/api-base";
export default function Page(){return <MicrosoftAdminAccess apiBase={STAFFING_API_BASE_URL} />;}
